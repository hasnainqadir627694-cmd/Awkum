/**
 * Pure domain types, validation, precision, conflict-detection, and summary policies
 * for the AWKUM ClassHub Quiz & Assessment Management System.
 *
 * Shared by Express backend handlers, Firestore client services, React views,
 * PDF/PNG exporters, and unit/integration tests.
 */

export const QUIZ_INSTITUTION_ID = 'awkum_mardan';
export const QUIZ_INSTITUTION_NAME = 'Abdul Wali Khan University Mardan';
export const QUIZ_MARK_PRECISION = 2;
export const QUIZ_MAX_TOTAL_MARKS = 1000;
export const QUIZ_DEFAULT_ASSISTANT_EXPIRY_HOURS = 24;
export const QUIZ_MIN_ASSISTANT_EXPIRY_HOURS = 1;
export const QUIZ_MAX_ASSISTANT_EXPIRY_HOURS = 168; // 7 days

export type QuizStatus =
  | 'draft'
  | 'in_progress'
  | 'awaiting_review'
  | 'finalizing'
  | 'finalized';

export type QuizRosterStatus = 'initializing' | 'ready' | 'failed';

export type QuizEntryStatus = 'blank' | 'entered' | 'auto_zero';

export type QuizEntrySource =
  | 'none'
  | 'teacher'
  | 'assistant'
  | 'system_finalization';

export type QuizMarkEntryTaskStatus =
  | 'assigned'
  | 'in_progress'
  | 'submitted'
  | 'revoked'
  | 'expired';

export type QuizAuditEventType =
  | 'quiz_created'
  | 'quiz_edited'
  | 'roster_refreshed'
  | 'assistant_assigned'
  | 'assistant_replaced'
  | 'assistant_revoked'
  | 'assistant_task_expired'
  | 'assistant_started'
  | 'assistant_submitted'
  | 'teacher_marks_saved'
  | 'assistant_marks_saved'
  | 'teacher_mark_modified'
  | 'marks_auto_zeroed'
  | 'quiz_finalized'
  | 'quiz_reopened'
  | 'results_exported';

export interface QuizFinalizationHistoryEntry {
  revision: number;
  finalizedAt: string;
  finalizedByUid: string;
  finalizedByName: string;
  rosterCount: number;
  enteredCount: number;
  autoZeroCount: number;
  averageMarks: number | null;
}

export interface QuizRecord {
  id: string;
  institutionId: string;
  institutionName: string;
  createdByTeacherUid: string;
  createdByTeacherName: string;
  createdByTeacherEmail: string;
  teacherAssignmentId: string;
  sectionSubjectId: string;
  catalogSubjectId?: string | null;
  subjectId: string;
  subjectName: string;
  subjectCode: string;
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  academicSession?: string | null;
  quizName: string;
  quizNumber: number | null;
  questionCount: number | null;
  totalMarks: number;
  quizDate: string; // YYYY-MM-DD
  status: QuizStatus;
  rosterStatus: QuizRosterStatus;
  rosterCount: number;
  enteredCount: number;
  blankCount: number;
  autoZeroCount: number;
  rosterVersion: number;
  currentMarkEntryTaskId: string | null;
  currentAssistantUid: string | null;
  currentAssistantName: string | null;
  currentAssistantRollNumber: string | null;
  currentAssistantStatus: QuizMarkEntryTaskStatus | null;
  currentAssistantExpiresAt: string | null;
  currentAssistantExpiresAtMs: number | null;
  lastAssistantSubmittedAt: string | null;
  resultRevision: number;
  finalizedAt: string | null;
  finalizedByUid: string | null;
  finalizedByName: string | null;
  reopenedAt: string | null;
  reopenedByUid: string | null;
  reopenedReason: string | null;
  finalizationHistory: QuizFinalizationHistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface QuizStudentResult {
  studentUid: string;
  enrollmentId: string;
  studentNameSnapshot: string;
  rollNumberSnapshot: string;
  gender?: 'male' | 'female';
  classId: string;
  sectionId: string;
  academicSession?: string | null;
  obtainedMarks: number | null;
  entryStatus: QuizEntryStatus;
  entrySource: QuizEntrySource;
  enteredByUid: string | null;
  enteredByName: string | null;
  version: number;
  automaticallyZeroed: boolean;
  zeroReason: string | null;
  finalizedAt: string | null;
  finalizationRevision: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface QuizMarkEntryTask {
  id: string;
  quizId: string;
  teacherUid: string;
  teacherName: string;
  helperUid: string;
  helperName: string;
  helperRollNumber: string;
  helperIsCR: boolean;
  helperIsGR?: boolean;
  helperGender?: 'male' | 'female';
  sectionSubjectId: string;
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  subjectName: string;
  subjectCode: string;
  quizName: string;
  quizNumber: number | null;
  totalMarks: number;
  quizDate: string;
  status: QuizMarkEntryTaskStatus;
  assignedAt: string;
  expiresAt: string;
  expiresAtMs: number;
  startedAt: string | null;
  submittedAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  createdBy: string;
  updatedAt: string;
}

export interface QuizAuditEvent {
  id: string;
  quizId: string;
  eventType: QuizAuditEventType;
  actorUid: string;
  actorName: string;
  actorType: 'teacher' | 'assistant' | 'system' | 'admin';
  affectedStudentUid?: string | null;
  affectedStudentName?: string | null;
  taskId?: string | null;
  previousValue?: unknown;
  newValue?: unknown;
  details?: string | null;
  revision: number;
  createdAt: string;
}

export interface EligibleAssistantCandidate {
  studentUid: string;
  enrollmentId: string;
  studentName: string;
  rollNumber: string;
  className: string;
  sectionName: string;
  assignedClass: string;
  isCR: boolean;
  isGR?: boolean;
  gender?: 'male' | 'female';
}

export interface QuizSummaryStats {
  totalStudents: number;
  enteredCount: number;
  blankCount: number;
  autoZeroCount: number;
  explicitZeroCount: number;
  totalZeroCount: number;
  highestMarks: number | null;
  lowestMarks: number | null;
  averageMarks: number | null;
  averagePercentage: number | null;
}

export interface MarkEntryInputRow {
  studentUid: string;
  obtainedMarks: number | string | null;
  expectedVersion?: number;
  forceOverwrite?: boolean;
}

export interface MarkConflictDetail {
  studentUid: string;
  studentName: string;
  code: 'TEACHER_MARK_PROTECTED' | 'VERSION_CONFLICT';
  message: string;
  currentMarks: number | null;
  currentEntryStatus: QuizEntryStatus;
  currentEntrySource: QuizEntrySource;
  currentVersion: number;
}

export function roundMarkPrecision(value: number): number {
  const factor = 10 ** QUIZ_MARK_PRECISION;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function hasValidDecimalPrecision(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  const rounded = roundMarkPrecision(value);
  return Math.abs(value - rounded) < 1e-9;
}

export function formatQuizMark(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  const rounded = roundMarkPrecision(value);
  if (Number.isInteger(rounded)) return String(rounded);
  return rounded.toFixed(QUIZ_MARK_PRECISION).replace(/\.?0+$/, '');
}

export function formatPercentageDisplay(obtained: number | null | undefined, totalMarks: number): string {
  if (obtained === null || obtained === undefined || !Number.isFinite(obtained) || totalMarks <= 0) {
    return '—';
  }
  const pct = (obtained / totalMarks) * 100;
  return `${roundMarkPrecision(pct).toFixed(1).replace(/\.0$/, '')}%`;
}

export function getLocalIsoDateString(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export interface ValidatedQuizDraftInput {
  quizName: string;
  quizNumber: number | null;
  questionCount: number | null;
  totalMarks: number;
  quizDate: string;
}

export function validateQuizDraftInput(raw: {
  quizName?: unknown;
  quizNumber?: unknown;
  questionCount?: unknown;
  totalMarks?: unknown;
  quizDate?: unknown;
}, nowMs = Date.now()): { ok: true; value: ValidatedQuizDraftInput } | { ok: false; error: string } {
  const quizName = String(raw.quizName ?? '').trim().replace(/\s+/g, ' ');
  if (quizName.length < 2) {
    return { ok: false, error: 'Quiz name is required and must be at least 2 characters.' };
  }
  if (quizName.length > 120) {
    return { ok: false, error: 'Quiz name must not exceed 120 characters.' };
  }

  let quizNumber: number | null = null;
  if (raw.quizNumber !== undefined && raw.quizNumber !== null && String(raw.quizNumber).trim() !== '') {
    const parsedNum = Number(raw.quizNumber);
    if (!Number.isInteger(parsedNum) || parsedNum < 1 || parsedNum > 999) {
      return { ok: false, error: 'Quiz number must be a whole number between 1 and 999.' };
    }
    quizNumber = parsedNum;
  }

  let questionCount: number | null = null;
  if (
    raw.questionCount !== undefined &&
    raw.questionCount !== null &&
    String(raw.questionCount).trim() !== ''
  ) {
    const parsedQ = Number(raw.questionCount);
    if (!Number.isInteger(parsedQ) || parsedQ < 1 || parsedQ > 500) {
      return { ok: false, error: 'Number of questions must be a positive whole number between 1 and 500.' };
    }
    questionCount = parsedQ;
  }

  const rawTotal = raw.totalMarks;
  if (rawTotal === undefined || rawTotal === null || String(rawTotal).trim() === '') {
    return { ok: false, error: 'Total marks is required.' };
  }
  const parsedTotal = Number(rawTotal);
  if (!Number.isFinite(parsedTotal) || parsedTotal <= 0) {
    return { ok: false, error: 'Total marks must be a valid number greater than zero.' };
  }
  if (parsedTotal > QUIZ_MAX_TOTAL_MARKS) {
    return { ok: false, error: `Total marks cannot exceed ${QUIZ_MAX_TOTAL_MARKS}.` };
  }
  if (!hasValidDecimalPrecision(parsedTotal)) {
    return {
      ok: false,
      error: `Total marks supports at most ${QUIZ_MARK_PRECISION} decimal places.`,
    };
  }

  let quizDate = String(raw.quizDate ?? '').trim();
  if (!quizDate) {
    quizDate = getLocalIsoDateString(nowMs);
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(quizDate)) {
    return { ok: false, error: 'Quiz date must be in YYYY-MM-DD format.' };
  }

  return {
    ok: true,
    value: {
      quizName,
      quizNumber,
      questionCount,
      totalMarks: roundMarkPrecision(parsedTotal),
      quizDate,
    },
  };
}

export function validateObtainedMark(
  rawValue: number | string | null | undefined,
  totalMarks: number
):
  | { ok: true; value: number | null; entryStatus: 'blank' | 'entered' }
  | { ok: false; error: string } {
  if (rawValue === null || rawValue === undefined) {
    return { ok: true, value: null, entryStatus: 'blank' };
  }

  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (trimmed === '') {
      return { ok: true, value: null, entryStatus: 'blank' };
    }
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return { ok: false, error: 'Marks must be a valid numeric value.' };
    }
    const parsed = Number(trimmed);
    return validateParsedNumericMark(parsed, totalMarks);
  }

  if (typeof rawValue === 'number') {
    return validateParsedNumericMark(rawValue, totalMarks);
  }

  return { ok: false, error: 'Marks must be a valid number or left blank.' };
}

function validateParsedNumericMark(
  parsed: number,
  totalMarks: number
): { ok: true; value: number; entryStatus: 'entered' } | { ok: false; error: string } {
  if (!Number.isFinite(parsed)) {
    return { ok: false, error: 'Marks must be a finite numeric value.' };
  }
  if (parsed < 0) {
    return { ok: false, error: 'Marks cannot be negative (minimum is 0).' };
  }
  if (parsed > totalMarks) {
    return {
      ok: false,
      error: `Marks (${formatQuizMark(parsed)}) cannot exceed quiz total marks (${formatQuizMark(totalMarks)}).`,
    };
  }
  if (!hasValidDecimalPrecision(parsed)) {
    return {
      ok: false,
      error: `Marks support at most ${QUIZ_MARK_PRECISION} decimal places.`,
    };
  }
  return {
    ok: true,
    value: roundMarkPrecision(parsed),
    entryStatus: 'entered',
  };
}

export function validateAssistantExpiryHours(rawHours: unknown): {
  ok: true;
  hours: number;
} | { ok: false; error: string } {
  if (rawHours === undefined || rawHours === null || String(rawHours).trim() === '') {
    return { ok: true, hours: QUIZ_DEFAULT_ASSISTANT_EXPIRY_HOURS };
  }
  const parsed = Number(rawHours);
  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < QUIZ_MIN_ASSISTANT_EXPIRY_HOURS ||
    parsed > QUIZ_MAX_ASSISTANT_EXPIRY_HOURS
  ) {
    return {
      ok: false,
      error: `Access expiry must be between ${QUIZ_MIN_ASSISTANT_EXPIRY_HOURS} and ${QUIZ_MAX_ASSISTANT_EXPIRY_HOURS} hours.`,
    };
  }
  return { ok: true, hours: parsed };
}

export function isTaskEffectivelyActive(
  task: Pick<QuizMarkEntryTask, 'status' | 'expiresAtMs'> | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!task) return false;
  if (task.status !== 'assigned' && task.status !== 'in_progress') return false;
  return Number.isFinite(task.expiresAtMs) && task.expiresAtMs > nowMs;
}

export function evaluateMarkRowWritePermission(params: {
  existing: QuizStudentResult;
  actorType: 'teacher' | 'assistant';
  actorUid: string;
  expectedVersion?: number;
  forceOverwrite?: boolean;
}): { allowed: true } | { allowed: false; conflict: MarkConflictDetail } {
  const { existing, actorType, actorUid, expectedVersion, forceOverwrite } = params;

  if (actorType === 'assistant') {
    if (existing.entrySource === 'teacher' && existing.entryStatus !== 'blank') {
      return {
        allowed: false,
        conflict: {
          studentUid: existing.studentUid,
          studentName: existing.studentNameSnapshot,
          code: 'TEACHER_MARK_PROTECTED',
          message: `${existing.studentNameSnapshot}'s mark was already entered by the teacher and cannot be overwritten by an assistant.`,
          currentMarks: existing.obtainedMarks,
          currentEntryStatus: existing.entryStatus,
          currentEntrySource: existing.entrySource,
          currentVersion: existing.version,
        },
      };
    }

    if (expectedVersion !== undefined && expectedVersion !== existing.version) {
      return {
        allowed: false,
        conflict: {
          studentUid: existing.studentUid,
          studentName: existing.studentNameSnapshot,
          code: 'VERSION_CONFLICT',
          message: `${existing.studentNameSnapshot}'s row was updated since you loaded it. Refresh to see the latest marks before saving.`,
          currentMarks: existing.obtainedMarks,
          currentEntryStatus: existing.entryStatus,
          currentEntrySource: existing.entrySource,
          currentVersion: existing.version,
        },
      };
    }

    return { allowed: true };
  }

  // Teacher always has final override authority; warn on stale version unless explicitly forced
  if (
    !forceOverwrite &&
    expectedVersion !== undefined &&
    expectedVersion !== existing.version
  ) {
    return {
      allowed: false,
      conflict: {
        studentUid: existing.studentUid,
        studentName: existing.studentNameSnapshot,
        code: 'VERSION_CONFLICT',
        message: `${existing.studentNameSnapshot}'s row was recently updated (likely by the student assistant). Review the latest value or confirm to overwrite.`,
        currentMarks: existing.obtainedMarks,
        currentEntryStatus: existing.entryStatus,
        currentEntrySource: existing.entrySource,
        currentVersion: existing.version,
      },
    };
  }

  return { allowed: true };
}

export function computeQuizSummaryStats(
  rows: ReadonlyArray<Pick<QuizStudentResult, 'obtainedMarks' | 'entryStatus' | 'automaticallyZeroed'>>,
  totalMarks: number
): QuizSummaryStats {
  const totalStudents = rows.length;
  let enteredCount = 0;
  let blankCount = 0;
  let autoZeroCount = 0;
  let explicitZeroCount = 0;
  const numericScores: number[] = [];

  for (const row of rows) {
    if (row.entryStatus === 'blank' || row.obtainedMarks === null) {
      blankCount += 1;
      continue;
    }
    if (row.entryStatus === 'auto_zero' || row.automaticallyZeroed) {
      autoZeroCount += 1;
    } else {
      enteredCount += 1;
      if (row.obtainedMarks === 0) {
        explicitZeroCount += 1;
      }
    }
    if (typeof row.obtainedMarks === 'number' && Number.isFinite(row.obtainedMarks)) {
      numericScores.push(row.obtainedMarks);
    }
  }

  const totalZeroCount = autoZeroCount + explicitZeroCount;

  if (numericScores.length === 0) {
    return {
      totalStudents,
      enteredCount,
      blankCount,
      autoZeroCount,
      explicitZeroCount,
      totalZeroCount,
      highestMarks: null,
      lowestMarks: null,
      averageMarks: null,
      averagePercentage: null,
    };
  }

  let highest = numericScores[0];
  let lowest = numericScores[0];
  let sum = 0;
  for (const s of numericScores) {
    if (s > highest) highest = s;
    if (s < lowest) lowest = s;
    sum += s;
  }

  const avg = roundMarkPrecision(sum / numericScores.length);
  const avgPct = totalMarks > 0 ? roundMarkPrecision((avg / totalMarks) * 100) : null;

  return {
    totalStudents,
    enteredCount,
    blankCount,
    autoZeroCount,
    explicitZeroCount,
    totalZeroCount,
    highestMarks: roundMarkPrecision(highest),
    lowestMarks: roundMarkPrecision(lowest),
    averageMarks: avg,
    averagePercentage: avgPct,
  };
}

export function sortQuizStudentRows<
  T extends Pick<QuizStudentResult, 'rollNumberSnapshot' | 'studentNameSnapshot' | 'studentUid'>
>(rows: ReadonlyArray<T>): T[] {
  return [...rows].sort((a, b) => {
    const rollCmp = (a.rollNumberSnapshot || '').localeCompare(
      b.rollNumberSnapshot || '',
      undefined,
      { numeric: true, sensitivity: 'base' }
    );
    if (rollCmp !== 0) return rollCmp;
    const nameCmp = (a.studentNameSnapshot || '').localeCompare(
      b.studentNameSnapshot || '',
      undefined,
      { sensitivity: 'base' }
    );
    if (nameCmp !== 0) return nameCmp;
    return a.studentUid.localeCompare(b.studentUid);
  });
}

export function deriveNonFinalizedQuizStatus(
  currentStatus: QuizStatus,
  enteredPlusAutoZeroCount: number,
  hasSubmittedAssistantTask: boolean
): QuizStatus {
  if (currentStatus === 'finalized' || currentStatus === 'finalizing') {
    return currentStatus;
  }
  if (hasSubmittedAssistantTask || currentStatus === 'awaiting_review') {
    return 'awaiting_review';
  }
  if (enteredPlusAutoZeroCount > 0) {
    return 'in_progress';
  }
  return 'draft';
}
