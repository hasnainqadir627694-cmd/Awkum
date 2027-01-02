import { apiFetch as fetch } from './apiFetch';
/**
 * Authoritative Frontend API Client & Real-Time Firestore Subscription Helpers
 * for the AWKUM ClassHub Smart Live Attendance, Temporary Assistant Delegation,
 * CR Review & Confirmation, Previous Class Recovery, and WhatsApp Sharing System.
 */

import {
  collection,
  doc,
  limit,
  onSnapshot,
  query,
  where,
  Unsubscribe,
} from 'firebase/firestore';
import { auth, db } from './firebase';
import { isSnapshotFromCache, recordListenerStart } from './clientFirestoreMetrics';
import {
  AttendanceActorRole,
  AttendanceAssistantTaskDoc,
  AttendanceAuditEventDoc,
  AttendanceEntryCounts,
  AttendanceEntryStatus,
  AttendanceGenderScope,
  AttendanceShareHistoryDoc,
  AttendanceShareMethod,
  AttendanceShareStatus,
  DailyAttendanceEntry,
  DailyAttendanceRecordDoc,
  EligibleAttendanceAssistantCandidate,
  LiveTimetableAttendanceEvaluation,
  PhysicalPresenceConfirmationMethod,
  ResolvedScheduledSessionInfo,
  isAttendanceAssistantTaskEffectivelyActive,
} from './smartAttendancePolicy';

export type AttendanceAssistantTask = AttendanceAssistantTaskDoc;

export interface AttendanceWorkspaceRow extends DailyAttendanceEntry {
  isOwnRow: boolean;
  canEdit: boolean;
}

export interface LiveAttendanceContextResponse {
  serverTimeMs: number;
  serverTimeIso: string;
  actorRole: AttendanceActorRole;
  genderScope?: AttendanceGenderScope | 'all';
  assignedClass: string;
  sectionId: string;
  attendanceRecordId: string;
  timetable: LiveTimetableAttendanceEvaluation;
  dailyRecord: DailyAttendanceRecordDoc | null;
  activeTask: AttendanceAssistantTaskDoc | null;
  latestTask: AttendanceAssistantTaskDoc | null;
}

export interface AttendanceWorkspaceResponse {
  serverTimeMs: number;
  actorRole: 'cr' | 'gr' | 'assistant' | 'master_admin';
  genderScope?: AttendanceGenderScope | 'all';
  attendanceRecordId: string;
  timetable: LiveTimetableAttendanceEvaluation;
  dailyRecord: Omit<DailyAttendanceRecordDoc, 'entries'>;
  rows: AttendanceWorkspaceRow[];
  counts: AttendanceEntryCounts;
  activeTask: AttendanceAssistantTaskDoc | null;
  latestTask: AttendanceAssistantTaskDoc | null;
  shareHistory: AttendanceShareHistoryDoc[];
}

export interface CRAttendanceReviewResponse {
  serverTimeMs: number;
  assignedClass: string;
  attendanceDate: string;
  genderScope?: AttendanceGenderScope | 'all';
  todayRecord: DailyAttendanceRecordDoc | null;
  activeTodayTask: AttendanceAssistantTaskDoc | null;
  awaitingReview: DailyAttendanceRecordDoc[];
  recentTasks: AttendanceAssistantTaskDoc[];
  shareHistory: AttendanceShareHistoryDoc[];
}

export interface PreviousPendingAttendanceItem {
  attendanceRecordId: string;
  attendanceDate: string;
  assignedClass: string;
  scheduledSession: ResolvedScheduledSessionInfo;
  workflowStatus: DailyAttendanceRecordDoc['workflowStatus'];
  counts: AttendanceEntryCounts | null;
  cutoffTimeKarachi: string;
  cutoffAtMs: number;
  activeTaskId: string | null;
  label: string;
}

export interface ResolvedTeacherShareTarget {
  available: boolean;
  unavailableReason: string | null;
  teacherUid: string | null;
  teacherName: string;
  teacherAssignmentId: string | null;
  subjectId: string | null;
  subjectName: string;
  subjectCode: string;
  scheduledSessionId: string | null;
  scheduledTime: string | null;
  normalizedE164: string;
  waDigits: string;
  isConfirmedByCR: boolean;
  whatsappMessage: string;
}

export class SmartAttendanceApiError extends Error {
  status: number;
  code: string;
  unmarkedCount?: number;
  unmarkedStudents?: Array<{ studentUid: string; studentName: string; rollNumber: string }>;
  currentTask?: AttendanceAssistantTaskDoc;

  constructor(
    message: string,
    status: number,
    code = 'ATTENDANCE_API_ERROR',
    extra?: {
      unmarkedCount?: number;
      unmarkedStudents?: Array<{ studentUid: string; studentName: string; rollNumber: string }>;
      currentTask?: AttendanceAssistantTaskDoc;
    }
  ) {
    super(message);
    this.name = 'SmartAttendanceApiError';
    this.status = status;
    this.code = code;
    this.unmarkedCount = extra?.unmarkedCount;
    this.unmarkedStudents = extra?.unmarkedStudents;
    this.currentTask = extra?.currentTask;
  }
}

async function getBearerHeaders(): Promise<Record<string, string>> {
  // A cached workspace can mount before Firebase restores the signed-in user.
  if (auth && !auth.currentUser) await auth.authStateReady();
  const user = auth?.currentUser;
  if (!user) {
    throw new SmartAttendanceApiError(
      'You must be signed in to perform this attendance operation.',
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

async function attendanceRequest<T>(
  path: string,
  options?: { method?: string; body?: unknown }
): Promise<T> {
  const headers = await getBearerHeaders();
  const res = await fetch(`/api/attendance${path}`, {
    method: options?.method || 'GET',
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const text = await res.text();
  let json: any;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      // A static host can return its HTML shell with status 200.
    }
  }

  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new SmartAttendanceApiError(
      'Attendance is unavailable. Try refreshing shortly.',
      res.ok ? 502 : res.status,
      'INVALID_ATTENDANCE_RESPONSE'
    );
  }

  if (!res.ok) {
    throw new SmartAttendanceApiError(
      json?.error || `Attendance request failed with status ${res.status}.`,
      res.status,
      json?.code || 'ATTENDANCE_API_ERROR',
      {
        unmarkedCount: typeof json?.unmarkedCount === 'number' ? json.unmarkedCount : undefined,
        unmarkedStudents: Array.isArray(json?.unmarkedStudents)
          ? json.unmarkedStudents
          : undefined,
        currentTask: json?.currentTask || undefined,
      }
    );
  }

  return json as T;
}

// ---------------------------------------------------------------------------
// API Operations
// ---------------------------------------------------------------------------

export async function fetchLiveAttendanceContext(params?: {
  date?: string;
  taskId?: string;
  classId?: string;
  sectionId?: string;
}): Promise<LiveAttendanceContextResponse> {
  const qs = new URLSearchParams();
  if (params?.date) qs.set('date', params.date);
  if (params?.taskId) qs.set('taskId', params.taskId);
  if (params?.classId) qs.set('classId', params.classId);
  if (params?.sectionId) qs.set('sectionId', params.sectionId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return attendanceRequest<LiveAttendanceContextResponse>(`/live-context${suffix}`);
}

export async function fetchEligibleAttendanceAssistants(params?: {
  q?: string;
  date?: string;
  classId?: string;
  sectionId?: string;
  emergency?: boolean;
  genderScope?: AttendanceGenderScope;
}): Promise<{
  assignedClass: string;
  sectionId: string;
  attendanceDate: string;
  genderScope?: AttendanceGenderScope | 'all';
  candidates: EligibleAttendanceAssistantCandidate[];
}> {
  const qs = new URLSearchParams();
  if (params?.q && params.q.trim()) qs.set('q', params.q.trim());
  if (params?.date) qs.set('date', params.date);
  if (params?.classId) qs.set('classId', params.classId);
  if (params?.sectionId) qs.set('sectionId', params.sectionId);
  if (params?.emergency) qs.set('emergency', 'true');
  if (params?.genderScope) qs.set('genderScope', params.genderScope);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return attendanceRequest(`/eligible-assistants${suffix}`);
}

export async function assignAttendanceAssistant(payload: {
  assistantUid: string;
  physicalPresenceConfirmed: boolean;
  presenceConfirmationMethod: PhysicalPresenceConfirmationMethod;
  attendanceDate?: string;
  classId?: string;
  sectionId?: string;
  replaceExisting?: boolean;
  isEmergencyDelegation?: boolean;
  emergencyReason?: string;
}): Promise<{
  success: boolean;
  task: AttendanceAssistantTaskDoc;
  dailyRecord: DailyAttendanceRecordDoc;
  replacedTaskId: string | null;
}> {
  return attendanceRequest('/assistants/assign', {
    method: 'POST',
    body: payload,
  });
}

export async function replaceAttendanceAssistant(payload: {
  assistantUid: string;
  physicalPresenceConfirmed: boolean;
  presenceConfirmationMethod: PhysicalPresenceConfirmationMethod;
  attendanceDate?: string;
  classId?: string;
  sectionId?: string;
  isEmergencyDelegation?: boolean;
  emergencyReason?: string;
}): Promise<{
  success: boolean;
  task: AttendanceAssistantTaskDoc;
  dailyRecord: DailyAttendanceRecordDoc;
  replacedTaskId: string | null;
}> {
  return attendanceRequest('/assistants/replace', {
    method: 'POST',
    body: payload,
  });
}

export async function revokeAttendanceAssistant(
  taskId: string,
  reason?: string
): Promise<{ success: boolean; task: AttendanceAssistantTaskDoc }> {
  return attendanceRequest(`/assistants/${encodeURIComponent(taskId)}/revoke`, {
    method: 'POST',
    body: { reason: reason || 'Revoked by Class/Girl Representative.' },
  });
}

export async function fetchActiveAttendanceAssistantTask(): Promise<{
  serverTimeMs: number;
  activeTask: AttendanceAssistantTaskDoc | null;
  activeTasks: AttendanceAssistantTaskDoc[];
}> {
  return attendanceRequest('/assistant/active-task');
}

export async function fetchAttendanceWorkspace(params?: {
  taskId?: string;
  date?: string;
  classId?: string;
  sectionId?: string;
}): Promise<AttendanceWorkspaceResponse> {
  const qs = new URLSearchParams();
  if (params?.taskId) qs.set('taskId', params.taskId);
  if (params?.date) qs.set('date', params.date);
  if (params?.classId) qs.set('classId', params.classId);
  if (params?.sectionId) qs.set('sectionId', params.sectionId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const workspace = await attendanceRequest<AttendanceWorkspaceResponse>(`/workspace${suffix}`);
  if (!workspace.timetable || typeof workspace.timetable !== 'object' ||
      !workspace.dailyRecord || typeof workspace.dailyRecord !== 'object' ||
      !Array.isArray(workspace.rows) || !Array.isArray(workspace.shareHistory)) {
    throw new SmartAttendanceApiError(
      'Attendance details are incomplete. Refresh to retry.',
      502,
      'INVALID_ATTENDANCE_WORKSPACE'
    );
  }
  return workspace;
}

export async function saveAttendanceDraft(payload: {
  taskId?: string;
  attendanceDate?: string;
  classId?: string;
  scheduledSessionId?: string | null;
  entries: Array<{ studentUid: string; status: AttendanceEntryStatus; notes?: string }>;
}): Promise<{
  success: boolean;
  savedCount: number;
  counts: AttendanceEntryCounts;
  workflowStatus: DailyAttendanceRecordDoc['workflowStatus'];
  rows: AttendanceWorkspaceRow[];
}> {
  return attendanceRequest('/draft', {
    method: 'POST',
    body: payload,
  });
}

export async function submitAttendanceToCR(payload: {
  taskId: string;
  entries?: Array<{ studentUid: string; status: AttendanceEntryStatus; notes?: string }>;
}): Promise<{
  success: boolean;
  alreadySubmitted: boolean;
  message: string;
  task: AttendanceAssistantTaskDoc;
  counts: AttendanceEntryCounts | null;
}> {
  return attendanceRequest('/submit-to-cr', {
    method: 'POST',
    body: payload,
  });
}

export async function fetchCRAttendanceReview(params?: {
  projection?: 'today-task' | 'tasks';
  date?: string;
  classId?: string;
}): Promise<CRAttendanceReviewResponse> {
  const qs = new URLSearchParams();
  if (params?.date) qs.set('date', params.date);
  if (params?.classId) qs.set('classId', params.classId);
  if (params?.projection) qs.set('projection', params.projection);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return attendanceRequest<CRAttendanceReviewResponse>(`/cr/review${suffix}`);
}

export async function confirmCRAttendance(payload: {
  attendanceRecordId?: string;
  attendanceDate?: string;
  classId?: string;
  entries?: Array<{ studentUid: string; status: AttendanceEntryStatus; notes?: string }>;
  unmarkedResolution?: 'require_all_marked' | 'mark_unmarked_absent';
}): Promise<{
  success: boolean;
  alreadyConfirmed: boolean;
  dailyRecord: DailyAttendanceRecordDoc;
  counts: AttendanceEntryCounts;
}> {
  return attendanceRequest('/cr/confirm', {
    method: 'POST',
    body: payload,
  });
}

export async function fetchPreviousPendingAttendance(params?: {
  date?: string;
  classId?: string;
}): Promise<{
  serverTimeMs: number;
  mode: LiveTimetableAttendanceEvaluation['mode'];
  pendingItems: PreviousPendingAttendanceItem[];
}> {
  const qs = new URLSearchParams();
  if (params?.date) qs.set('date', params.date);
  if (params?.classId) qs.set('classId', params.classId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return attendanceRequest(`/previous-pending${suffix}`);
}

export async function resolveScheduledTeacherShareTarget(payload: {
  attendanceRecordId: string;
  taskId?: string;
  scheduledSessionId?: string | null;
}): Promise<ResolvedTeacherShareTarget> {
  return attendanceRequest<ResolvedTeacherShareTarget>('/share/resolve-target', {
    method: 'POST',
    body: payload,
  });
}

export async function prepareAttendanceShare(payload: {
  attendanceRecordId: string;
  taskId?: string;
  scheduledSessionId?: string | null;
  teacherUid?: string | null;
  teacherName?: string;
  subjectName?: string | null;
  method: AttendanceShareMethod;
  messagePreview?: string;
  entries?: Array<{ studentUid: string; status: AttendanceEntryStatus; notes?: string }>;
}): Promise<{
  success: boolean;
  shareRecord: AttendanceShareHistoryDoc;
  workflowStatus: DailyAttendanceRecordDoc['workflowStatus'];
  finalized: boolean;
}> {
  return attendanceRequest('/share/prepare', {
    method: 'POST',
    body: payload,
  });
}

export async function recordAttendanceShareStatus(payload: {
  shareId: string;
  shareStatus: AttendanceShareStatus;
  method?: AttendanceShareMethod;
  failureReason?: string;
}): Promise<{
  success: boolean;
  shareRecord: AttendanceShareHistoryDoc;
}> {
  return attendanceRequest('/share/status', {
    method: 'POST',
    body: payload,
  });
}

export async function fetchAttendanceDelegationHistory(classId?: string): Promise<{
  assignedClass: string;
  tasks: AttendanceAssistantTaskDoc[];
  shareHistory: AttendanceShareHistoryDoc[];
  auditEvents: AttendanceAuditEventDoc[];
}> {
  const qs = classId ? `?classId=${encodeURIComponent(classId)}` : '';
  return attendanceRequest(`/history${qs}`);
}

// ---------------------------------------------------------------------------
// Real-Time Firestore Subscriptions (with automatic expiry timers)
// ---------------------------------------------------------------------------

/**
 * Real-time subscription to a student's active temporary Attendance Assistant tasks.
 * Automatically drops tasks immediately upon revocation, submission, completion, or expiry
 * so the Student Portal "Attendance Assistant" menu disappears in real time.
 */
export function subscribeToStudentActiveAttendanceTasks(
  studentUid: string,
  onChange: (activeTasks: AttendanceAssistantTaskDoc[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const effectiveUid = auth?.currentUser?.uid || studentUid;
  if (!db || !effectiveUid) {
    onChange([]);
    return () => {};
  }

  let latestRawTasks: AttendanceAssistantTaskDoc[] = [];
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
      .filter((task) => isAttendanceAssistantTaskEffectivelyActive(task, nowMs))
      .sort((a, b) => (b.assignedAt || '').localeCompare(a.assignedAt || ''));

    onChange(active);

    if (active.length > 0) {
      let nearestExpiryMs = Infinity;
      for (const t of active) {
        if (typeof t.expiresAtMs === 'number' && t.expiresAtMs < nearestExpiryMs) {
          nearestExpiryMs = t.expiresAtMs;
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

  const tracker = recordListenerStart({
    collection: 'attendanceAssistantTasks',
    label: 'student_attendance_tasks_bounded',
    source: 'attendanceAssistantService.subscribeToStudentActiveAttendanceTasks',
  });
  const q = query(
    collection(db, 'attendanceAssistantTasks'),
    where('assistantUid', '==', effectiveUid),
    limit(40)
  );

  const unsubscribe = onSnapshot(
    q,
    (snapshot) => {
      tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
      const all: AttendanceAssistantTaskDoc[] = [];
      snapshot.forEach((docSnap) => {
        if (!docSnap.exists()) return;
        all.push({
          ...(docSnap.data() as AttendanceAssistantTaskDoc),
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
    tracker.recordEnd();
  };
}

/**
 * Real-time subscription to a section's attendance assistant tasks (for CR Panel live sync).
 */
export function subscribeToSectionAttendanceTasks(
  assignedClass: string,
  onChange: (tasks: AttendanceAssistantTaskDoc[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!db || !assignedClass) {
    onChange([]);
    return () => {};
  }

  const tracker = recordListenerStart({
    collection: 'attendanceAssistantTasks',
    label: 'section_attendance_tasks_bounded',
    source: 'attendanceAssistantService.subscribeToSectionAttendanceTasks',
  });
  const q = query(
    collection(db, 'attendanceAssistantTasks'),
    where('classId', '==', assignedClass),
    limit(60)
  );

  const unsub = onSnapshot(
    q,
    (snapshot) => {
      tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
      const items: AttendanceAssistantTaskDoc[] = [];
      snapshot.forEach((docSnap) => {
        if (!docSnap.exists()) return;
        items.push({
          ...(docSnap.data() as AttendanceAssistantTaskDoc),
          id: docSnap.id,
        });
      });
      items.sort((a, b) => (b.assignedAt || '').localeCompare(a.assignedAt || ''));
      onChange(items);
    },
    (err) => {
      if (onError) onError(err);
    }
  );
  return () => {
    unsub();
    tracker.recordEnd();
  };
}

/**
 * Real-time subscription to a single daily attendance record (so CR sees assistant drafts/submissions live).
 */
export function subscribeToDailyAttendanceRecord(
  recordId: string,
  onChange: (record: DailyAttendanceRecordDoc | null) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  if (!db || !recordId) {
    onChange(null);
    return () => {};
  }

  return onSnapshot(
    doc(db, 'attendanceSessions', recordId),
    (snap) => {
      if (!snap.exists()) {
        onChange(null);
        return;
      }
      onChange({
        ...(snap.data() as DailyAttendanceRecordDoc),
        id: snap.id,
      });
    },
    (err) => {
      if (onError) onError(err);
    }
  );
}
