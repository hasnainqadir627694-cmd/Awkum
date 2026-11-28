/**
 * Frontend API client and real-time Firestore subscription helpers
 * for the AWKUM ClassHub Quiz & Assessment Management System.
 */

import {
  collection,
  onSnapshot,
  query,
  where,
  Unsubscribe,
} from 'firebase/firestore';
import { auth, db } from './firebase';
import {
  EligibleAssistantCandidate,
  MarkConflictDetail,
  MarkEntryInputRow,
  QuizAuditEvent,
  QuizMarkEntryTask,
  QuizRecord,
  QuizStudentResult,
  QuizSummaryStats,
  isTaskEffectivelyActive,
  sortQuizStudentRows,
} from './quizPolicy';

export interface RestrictedAssistantStudentRow {
  studentUid: string;
  enrollmentId: string;
  studentNameSnapshot: string;
  rollNumberSnapshot: string;
  classId: string;
  sectionId: string;
  obtainedMarks: number | null;
  entryStatus: QuizStudentResult['entryStatus'];
  entrySource: QuizStudentResult['entrySource'];
  version: number;
  automaticallyZeroed: boolean;
  isOwnRow: boolean;
  isTeacherLocked: boolean;
}

export interface RestrictedAssistantQuizSummary {
  id: string;
  quizName: string;
  quizNumber: number | null;
  questionCount: number | null;
  totalMarks: number;
  quizDate: string;
  className: string;
  sectionName: string;
  assignedClass: string;
  subjectName: string;
  subjectCode: string;
  createdByTeacherName: string;
  status: QuizRecord['status'];
  rosterCount: number;
  enteredCount: number;
  blankCount: number;
}

export interface TeacherQuizDetailResponse {
  actorRole: 'teacher' | 'admin';
  quiz: QuizRecord;
  students: QuizStudentResult[];
  activeTask: QuizMarkEntryTask | null;
  summary: QuizSummaryStats;
}

export interface AssistantQuizDetailResponse {
  actorRole: 'assistant';
  quiz: RestrictedAssistantQuizSummary;
  students: RestrictedAssistantStudentRow[];
  activeTask: QuizMarkEntryTask;
}

export type QuizDetailResponse =
  | TeacherQuizDetailResponse
  | AssistantQuizDetailResponse;

export interface FinalizedQuizResultsPayload {
  quiz: QuizRecord;
  students: QuizStudentResult[];
  summary: QuizSummaryStats;
  revision: number;
}

export class QuizApiError extends Error {
  status: number;
  code: string;
  conflicts?: MarkConflictDetail[];
  blankCount?: number;
  blankStudents?: Array<{ studentUid: string; studentName: string; rollNumber: string }>;
  latestStudents?: Array<QuizStudentResult | RestrictedAssistantStudentRow>;

  constructor(
    message: string,
    status: number,
    code = 'QUIZ_API_ERROR',
    extra?: {
      conflicts?: MarkConflictDetail[];
      blankCount?: number;
      blankStudents?: Array<{ studentUid: string; studentName: string; rollNumber: string }>;
      latestStudents?: Array<QuizStudentResult | RestrictedAssistantStudentRow>;
    }
  ) {
    super(message);
    this.name = 'QuizApiError';
    this.status = status;
    this.code = code;
    this.conflicts = extra?.conflicts;
    this.blankCount = extra?.blankCount;
    this.blankStudents = extra?.blankStudents;
    this.latestStudents = extra?.latestStudents;
  }
}

async function getBearerHeaders(): Promise<Record<string, string>> {
  const user = auth?.currentUser;
  if (!user) {
    throw new QuizApiError(
      'You must be signed in to perform this quiz action.',
      401,
      'UNAUTHENTICATED'
    );
  }
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

async function quizRequest<T>(
  path: string,
  options?: { method?: string; body?: unknown }
): Promise<T> {
  const headers = await getBearerHeaders();
  const res = await fetch(`/api/quizzes${path}`, {
    method: options?.method || 'GET',
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const text = await res.text();
  let json: any = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { error: text };
    }
  }

  if (!res.ok) {
    throw new QuizApiError(
      json?.error || `Request failed with status ${res.status}.`,
      res.status,
      json?.code || 'QUIZ_API_ERROR',
      {
        conflicts: Array.isArray(json?.conflicts) ? json.conflicts : undefined,
        blankCount: typeof json?.blankCount === 'number' ? json.blankCount : undefined,
        blankStudents: Array.isArray(json?.blankStudents) ? json.blankStudents : undefined,
        latestStudents: Array.isArray(json?.latestStudents) ? json.latestStudents : undefined,
      }
    );
  }

  return json as T;
}

// ---------------------------------------------------------------------------
// Teacher API Methods
// ---------------------------------------------------------------------------

export async function fetchTeacherQuizzes(params?: {
  assignmentId?: string;
  sectionSubjectId?: string;
}): Promise<QuizRecord[]> {
  const qs = new URLSearchParams();
  if (params?.assignmentId) qs.set('assignmentId', params.assignmentId);
  if (params?.sectionSubjectId) qs.set('sectionSubjectId', params.sectionSubjectId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const data = await quizRequest<{ quizzes: QuizRecord[] }>(suffix);
  return Array.isArray(data.quizzes) ? data.quizzes : [];
}

export async function createQuiz(payload: {
  teacherAssignmentId: string;
  sectionSubjectId?: string;
  quizName: string;
  quizNumber?: number | null;
  questionCount?: number | null;
  totalMarks: number;
  quizDate?: string;
}): Promise<{ quiz: QuizRecord; students: QuizStudentResult[] }> {
  return quizRequest<{ quiz: QuizRecord; students: QuizStudentResult[] }>('', {
    method: 'POST',
    body: payload,
  });
}

export async function fetchQuizDetail(quizId: string): Promise<QuizDetailResponse> {
  return quizRequest<QuizDetailResponse>(`/${encodeURIComponent(quizId)}`);
}

export async function updateQuizDraft(
  quizId: string,
  payload: {
    quizName: string;
    quizNumber?: number | null;
    questionCount?: number | null;
    totalMarks: number;
    quizDate?: string;
  }
): Promise<{ quiz: QuizRecord }> {
  return quizRequest<{ quiz: QuizRecord }>(`/${encodeURIComponent(quizId)}`, {
    method: 'PATCH',
    body: payload,
  });
}

export async function refreshQuizRoster(
  quizId: string
): Promise<{ quiz: QuizRecord; students: QuizStudentResult[]; addedCount: number }> {
  return quizRequest<{ quiz: QuizRecord; students: QuizStudentResult[]; addedCount: number }>(
    `/${encodeURIComponent(quizId)}/refresh-roster`,
    { method: 'POST' }
  );
}

export async function saveTeacherQuizMarks(
  quizId: string,
  entries: MarkEntryInputRow[]
): Promise<{ quiz: QuizRecord; students: QuizStudentResult[]; savedCount: number }> {
  return quizRequest<{ quiz: QuizRecord; students: QuizStudentResult[]; savedCount: number }>(
    `/${encodeURIComponent(quizId)}/teacher-marks`,
    {
      method: 'POST',
      body: { entries },
    }
  );
}

export async function fetchEligibleQuizAssistants(
  quizId: string,
  searchQuery?: string
): Promise<EligibleAssistantCandidate[]> {
  const qs = searchQuery && searchQuery.trim() ? `?q=${encodeURIComponent(searchQuery.trim())}` : '';
  const data = await quizRequest<{ candidates: EligibleAssistantCandidate[] }>(
    `/${encodeURIComponent(quizId)}/eligible-assistants${qs}`
  );
  return Array.isArray(data.candidates) ? data.candidates : [];
}

export async function assignQuizMarkEntryAssistant(
  quizId: string,
  payload: {
    helperUid: string;
    expiryHours: number;
    replaceExisting?: boolean;
  }
): Promise<{ quiz: QuizRecord; task: QuizMarkEntryTask }> {
  return quizRequest<{ quiz: QuizRecord; task: QuizMarkEntryTask }>(
    `/${encodeURIComponent(quizId)}/assistant`,
    {
      method: 'POST',
      body: payload,
    }
  );
}

export async function revokeQuizMarkEntryTask(
  quizId: string,
  reason?: string
): Promise<{ quiz: QuizRecord; task: QuizMarkEntryTask }> {
  return quizRequest<{ quiz: QuizRecord; task: QuizMarkEntryTask }>(
    `/${encodeURIComponent(quizId)}/assistant/revoke`,
    {
      method: 'POST',
      body: { reason: reason || 'Revoked by teacher.' },
    }
  );
}

export async function finalizeQuizResults(
  quizId: string,
  confirmAutoZero: boolean
): Promise<{
  quiz: QuizRecord;
  students: QuizStudentResult[];
  summary: QuizSummaryStats;
  autoZeroedCount: number;
}> {
  return quizRequest<{
    quiz: QuizRecord;
    students: QuizStudentResult[];
    summary: QuizSummaryStats;
    autoZeroedCount: number;
  }>(`/${encodeURIComponent(quizId)}/finalize`, {
    method: 'POST',
    body: { confirmAutoZero },
  });
}

export async function reopenFinalizedQuiz(
  quizId: string,
  reason: string
): Promise<{ quiz: QuizRecord }> {
  return quizRequest<{ quiz: QuizRecord }>(`/${encodeURIComponent(quizId)}/reopen`, {
    method: 'POST',
    body: { reason },
  });
}

export async function fetchFinalizedQuizResults(
  quizId: string
): Promise<FinalizedQuizResultsPayload> {
  return quizRequest<FinalizedQuizResultsPayload>(
    `/${encodeURIComponent(quizId)}/finalized-results`
  );
}

export async function recordQuizExportAudit(
  quizId: string,
  format: 'pdf' | 'png'
): Promise<void> {
  try {
    await quizRequest<{ logged: boolean }>(
      `/${encodeURIComponent(quizId)}/export-audit`,
      {
        method: 'POST',
        body: { format },
      }
    );
  } catch {
    // Non-blocking audit telemetry
  }
}

export async function fetchQuizAuditHistory(quizId: string): Promise<QuizAuditEvent[]> {
  const data = await quizRequest<{ events: QuizAuditEvent[] }>(
    `/${encodeURIComponent(quizId)}/audit-history`
  );
  return Array.isArray(data.events) ? data.events : [];
}

// ---------------------------------------------------------------------------
// Student Assistant API Methods
// ---------------------------------------------------------------------------

export async function fetchStudentActiveQuizTasks(): Promise<QuizMarkEntryTask[]> {
  const data = await quizRequest<{ tasks: QuizMarkEntryTask[] }>('/student/active-tasks');
  return Array.isArray(data.tasks) ? data.tasks : [];
}

export async function saveAssistantQuizMarks(
  quizId: string,
  taskId: string,
  entries: MarkEntryInputRow[]
): Promise<{
  task: QuizMarkEntryTask;
  savedCount: number;
  progress: { rosterCount: number; enteredCount: number; blankCount: number };
  students: RestrictedAssistantStudentRow[];
}> {
  return quizRequest<{
    task: QuizMarkEntryTask;
    savedCount: number;
    progress: { rosterCount: number; enteredCount: number; blankCount: number };
    students: RestrictedAssistantStudentRow[];
  }>(`/${encodeURIComponent(quizId)}/assistant-marks`, {
    method: 'POST',
    body: { taskId, entries },
  });
}

export async function submitQuizMarkEntryTask(
  quizId: string,
  taskId: string,
  entries?: MarkEntryInputRow[]
): Promise<{
  submitted: true;
  task: QuizMarkEntryTask;
  summary: { totalStudents: number; enteredCount: number; blankCount: number };
}> {
  return quizRequest<{
    submitted: true;
    task: QuizMarkEntryTask;
    summary: { totalStudents: number; enteredCount: number; blankCount: number };
  }>(`/${encodeURIComponent(quizId)}/assistant-submit`, {
    method: 'POST',
    body: { taskId, entries: entries || [] },
  });
}

// ---------------------------------------------------------------------------
// Real-Time Firestore Subscriptions
// ---------------------------------------------------------------------------

export function subscribeToTeacherQuizzes(
  teacherUid: string,
  sectionSubjectId: string,
  onChange: (quizzes: QuizRecord[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const effectiveUid = auth?.currentUser?.uid || teacherUid;
  if (!db || !effectiveUid) {
    return () => {};
  }

  const q = query(
    collection(db, 'quizzes'),
    where('createdByTeacherUid', '==', effectiveUid)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: QuizRecord[] = [];
      snapshot.forEach((docSnap) => {
        if (!docSnap.exists()) return;
        const data = docSnap.data() as QuizRecord;
        if (sectionSubjectId) {
          const matchesSectionSubj =
            data.sectionSubjectId === sectionSubjectId ||
            data.subjectId === sectionSubjectId;
          if (!matchesSectionSubj) return;
        }
        items.push({ ...data, id: docSnap.id });
      });
      items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      onChange(items);
    },
    (err) => {
      if (onError) onError(err);
    }
  );
}

export function subscribeToQuizStudents(
  quizId: string,
  onChange: (rows: QuizStudentResult[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!db || !quizId) {
    return () => {};
  }

  return onSnapshot(
    collection(db, 'quizzes', quizId, 'students'),
    (snapshot) => {
      const rows: QuizStudentResult[] = [];
      snapshot.forEach((docSnap) => {
        if (!docSnap.exists()) return;
        rows.push({
          ...(docSnap.data() as QuizStudentResult),
          studentUid: docSnap.id,
        });
      });
      onChange(sortQuizStudentRows(rows));
    },
    (err) => {
      if (onError) onError(err);
    }
  );
}

/**
 * Real-time subscription to a student's active temporary quiz mark-entry tasks.
 * Automatically re-evaluates and drops tasks the moment their expiresAtMs elapses
 * so the temporary "Manage Quiz" menu item disappears immediately upon expiry,
 * submission, revocation, or quiz finalization.
 */
export function subscribeToStudentActiveQuizTasks(
  studentUid: string,
  onChange: (activeTasks: QuizMarkEntryTask[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const effectiveStudentUid = auth?.currentUser?.uid || studentUid;
  if (!db || !effectiveStudentUid) {
    onChange([]);
    return () => {};
  }

  let latestRawTasks: QuizMarkEntryTask[] = [];
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  };

  const emitFilteredAndSchedule = () => {
    clearTimer();
    const nowMs = Date.now();
    const active = latestRawTasks
      .filter((task) => isTaskEffectivelyActive(task, nowMs))
      .sort((a, b) => (b.assignedAt || '').localeCompare(a.assignedAt || ''));

    onChange(active);

    if (active.length > 0) {
      let nearestExpiryMs = Infinity;
      for (const task of active) {
        if (typeof task.expiresAtMs === 'number' && task.expiresAtMs < nearestExpiryMs) {
          nearestExpiryMs = task.expiresAtMs;
        }
      }
      if (Number.isFinite(nearestExpiryMs)) {
        const delayMs = Math.max(500, Math.min(nearestExpiryMs - nowMs + 250, 2_147_000_000));
        expiryTimer = setTimeout(() => {
          emitFilteredAndSchedule();
        }, delayMs);
      }
    }
  };

  const q = query(
    collection(db, 'quizMarkEntryTasks'),
    where('helperUid', '==', effectiveStudentUid)
  );

  const unsubscribe = onSnapshot(
    q,
    (snapshot) => {
      const all: QuizMarkEntryTask[] = [];
      snapshot.forEach((docSnap) => {
        if (!docSnap.exists()) return;
        all.push({
          ...(docSnap.data() as QuizMarkEntryTask),
          id: docSnap.id,
        });
      });
      latestRawTasks = all;
      emitFilteredAndSchedule();
    },
    (err) => {
      if (onError) onError(err);
    }
  );

  return () => {
    clearTimer();
    unsubscribe();
  };
}
