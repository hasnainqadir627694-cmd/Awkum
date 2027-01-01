/**
 * Unified Notification Fan-Out & Automated Asia/Karachi (PKT) Schedule Reminder Engine
 *
 * Mounted at `/api/notifications` in `server.ts`.
 * Provides:
 * - POST /api/notifications/sync-schedule    (mirrors published timetable metadata for background alerts)
 * - POST /api/notifications/student-sync     (evaluates 7:00 AM PKT summary & T-30m first-class alert for caller)
 * - POST /api/notifications/teacher-sync     (evaluates 7:00 AM PKT summary & T-30m every-class alerts for teacher)
 * - POST /api/notifications/notify-teacher   (RBAC-checked CR/GR instant class reminder with 5-minute cooldown)
 * - POST /api/notifications/broadcast-event  (RBAC-checked unified in-app + Web Push fan-out)
 * - POST /api/notifications/scheduler/tick   (cron/Admin endpoint for multi-section & multi-teacher PKT evaluation)
 */

import crypto from 'node:crypto';
import express, { Request, Response, Router } from 'express';
import type { InvitationVerifiedCaller } from './teacherInvitationHandler';
import {
  PushDbAdapter,
  PushSendFn,
  fanOutNotificationsAndPush,
  isPushVapidConfigured,
  sanitizeNotificationTargetUrl,
  validateStaffBroadcastScope,
} from './pushNotificationHandler';
import {
  isAccountEligible,
  isUserTeacherStatusActive,
  listAllDocsPaginated,
  resolveAuthoritativeSystemEventRecipients,
} from './recipientResolver';
import {
  buildDeterministicExceptionId,
  cleanScheduleClassKey,
  doClassSectionLabelsMatch,
  doesScheduleEntryBelongToTeacherAssignment,
  resolveActiveSectionRecipients,
} from '../lib/classCancellationPolicy';
import {
  CR_GR_NOTIFY_TEACHER_COOLDOWN_SECONDS,
  PRE_CLASS_REMINDER_LEAD_MINUTES,
  SCHEDULE_MORNING_CUTOFF_MINUTES_PKT,
  SCHEDULE_MORNING_SUMMARY_MINUTES_PKT,
  TEACHER_MORNING_SUMMARY_MINUTES_PKT,
  TeacherAssignmentMatchCandidate,
  evaluateSectionScheduleAlertWindows,
  evaluateTeacherScheduleAlertWindows,
  formatRepresentativeNotifyTeacherPayload,
  formatTime12hSafe,
} from '../lib/notificationPolicy';
import {
  RecurringSchedule,
  ScheduleOverrideItem,
  getKarachiDateTime,
  getOccurrencesForDate,
  timeStringToMinutes,
} from '../lib/scheduleEngine';
import { type AcademicCalendarTargetScope } from '../lib/academicCalendarPolicy';
import { loadAcademicCalendarBundle } from './academicCalendarHandler';
import { PwaNotificationCategory } from '../lib/pwaNotificationService';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';
import { evaluateMasterAdminAuthorization, sendSanitizedApiError } from './masterAdminAuth';
import { type BroadcastGenderTarget } from '../data/adminData';
import {
  DEFAULT_SPARK_DAILY_READ_QUOTA,
  DailyReadBudgetTracker,
  type DailyReadBudgetSnapshot,
  type SchedulerTickReadMetrics,
  createInstrumentedDbAdapter,
} from './firestoreReadMetrics';
import {
  DEFAULT_PLAN_HORIZON_DAYS,
  MAX_PLAN_HORIZON_DAYS,
  MIN_PLAN_HORIZON_DAYS,
  type NotificationDailyPlan,
  type NotificationPlanMetaDoc,
  type SectionNotificationIndexDoc,
  buildSectionPlanDocId,
  buildTeacherPlanDocId,
  computeCalendarVersion,
  computePlanNextActionState,
  computeSectionDailyPlan,
  computeTeacherDailyPlan,
  createPushSectionIndexMaintainer,
  enumerateHorizonDates,
  evaluateDuePlanAction,
  filterHorizonDatesAffectedByCalendarChange,
  normalizePlanFromFirestore,
  queryDueDailyPlans,
  syncSectionNotificationIndex,
  syncUserPushSubscriptionInSectionIndex,
} from './notificationPlanEngine';

export const DEFAULT_SCHEDULER_MAX_PROCESSING_MS = 20_000;
export const DEFAULT_SCHEDULER_MAX_JOBS_PER_TICK = 50;
export const DEFAULT_SCHEDULER_MAX_DEVICES_PER_TICK = 200;
export const DEFAULT_SCHEDULER_PUSH_CONCURRENCY = 8;
export const DEFAULT_SCHEDULER_LEASE_DURATION_MS = 90_000;
export const DEFAULT_SCHEDULER_MAX_RETRY_ATTEMPTS = 4;
export const DEFAULT_SCHEDULER_RETRY_BASE_DELAY_MS = 60_000;
export const DEFAULT_SCHEDULER_RATE_LIMIT_MAX_PER_MIN = 15;
export const DEFAULT_SCHEDULER_RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_RESPONSE_DETAIL_ITEMS = 50;

export type SchedulerJobStatus =
  | 'pending'
  | 'processing'
  | 'accepted_by_push_service'
  | 'failed'
  | 'expired';

export type SchedulerExecutionStage =
  | 'firebase_init'
  | 'firestore_initial_load'
  | 'firestore_expire_stale_jobs'
  | 'schedule_evaluation'
  | 'firestore_claim_transaction'
  | 'push_subscription_load'
  | 'notification_dispatch'
  | 'firestore_finalize_job'
  | 'firestore_runtime_state'
  | 'unknown';

export interface SanitizedSchedulerError {
  name: string;
  code: string;
  firebaseErrorCode: string;
  rawErrorCode: string | number | null;
  message: string;
  retryable: boolean;
  isPermissionOrAuthError: boolean;
  isMissingIndexError: boolean;
  isQuotaOrRateLimitError: boolean;
}

export interface SchedulerRuntimeDiagnostics {
  projectId?: string | null;
  databaseId?: string | null;
  firestoreMode?: string | null;
  credentialSource?: string | null;
  cloudRunDetected?: boolean;
  serviceName?: string | null;
  revisionName?: string | null;
}

export interface SchedulerHealthSnapshot {
  schedulerMode: 'external_cron_job';
  schedulerAuthMode: string;
  schedulerAuthConfigured: boolean;
  clientPollingAuthoritative: false;
  lastSuccessfulSchedulerTickAt: string | null;
  lastSchedulerTickStatus: 'idle' | 'ok' | 'partial_backlog' | 'error';
  pendingSchedulerWorkCount: number;
  lastSchedulerProcessingDurationMs: number | null;
  lastSchedulerErrorStage: SchedulerExecutionStage | null;
  lastSchedulerErrorCode: string | null;
  lastSchedulerCorrelationId: string | null;
}

export interface ScheduleNotificationHandlerOptions {
  authenticate: (req: Request) => Promise<InvitationVerifiedCaller | null>;
  db: PushDbAdapter;
  now?: () => number;
  hasAdminDb?: boolean;
  cronSecret?: string;
  schedulerAuthMode?: string;
  isProduction?: boolean;
  requireHttps?: boolean;
  maxProcessingMs?: number;
  maxJobsPerTick?: number;
  maxDevicesPerTick?: number;
  pushConcurrency?: number;
  leaseDurationMs?: number;
  maxRetryAttempts?: number;
  retryBaseDelayMs?: number;
  rateLimitMaxPerMinute?: number;
  rateLimitWindowMs?: number;
  metadataCacheTtlMs?: number;
  runtimeStateWriteIntervalMs?: number;
  /** Enable precomputed daily plan queue fast-path (default: true in production, opt-in in legacy tests) */
  enablePlanQueue?: boolean;
  /** Bounded future horizon in days for precomputed daily plans (default: 10, range 7..14) */
  planHorizonDays?: number;
  /** Estimated daily Firestore read quota for 50%/70%/85% warning logs (default: 50,000 Spark limit) */
  dailyReadQuota?: number;
  runtimeDiagnostics?: SchedulerRuntimeDiagnostics;
  onLog?: (entry: Record<string, any>) => void;
  sendNotificationFn?: PushSendFn;
  pushIndexSyncRetryBaseDelayMs?: number;
  pushIndexSyncMaxRetries?: number;
}

function cleanStr(val: unknown): string {
  return String(val || '').trim();
}

function safeIdSegment(val: string): string {
  return String(val || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function isPlaceholderCronSecret(secret: string): boolean {
  const s = cleanStr(secret);
  if (!s) return true;
  const lower = s.toLowerCase();
  return (
    lower.includes('replace_with') ||
    lower.includes('change_me') ||
    lower.includes('your_random_secret') ||
    lower.includes('your_secret') ||
    lower === 'placeholder' ||
    lower === 'changeme'
  );
}

export function isValidConfiguredCronSecret(secret: string | undefined): boolean {
  const s = cleanStr(secret);
  return Boolean(s) && !isPlaceholderCronSecret(s);
}

export function resolveSchedulerAuthMode(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = cleanStr(override ?? env.SCHEDULER_AUTH_MODE).toLowerCase();
  return raw || 'secret';
}

const GRPC_STATUS_CODE_NAMES: Record<number, string> = {
  1: 'CANCELLED',
  2: 'UNKNOWN',
  3: 'INVALID_ARGUMENT',
  4: 'DEADLINE_EXCEEDED',
  5: 'NOT_FOUND',
  6: 'ALREADY_EXISTS',
  7: 'PERMISSION_DENIED',
  8: 'RESOURCE_EXHAUSTED',
  9: 'FAILED_PRECONDITION',
  10: 'ABORTED',
  11: 'OUT_OF_RANGE',
  12: 'UNIMPLEMENTED',
  13: 'INTERNAL',
  14: 'UNAVAILABLE',
  15: 'DATA_LOSS',
  16: 'UNAUTHENTICATED',
};

const NON_RETRYABLE_SCHEDULER_CODES = new Set([
  'PERMISSION_DENIED',
  'UNAUTHENTICATED',
  'INVALID_ARGUMENT',
  'FAILED_PRECONDITION',
  'NOT_FOUND',
  'OUT_OF_RANGE',
  'UNIMPLEMENTED',
  'DATA_LOSS',
  'ADMIN_DB_UNAVAILABLE',
]);

/**
 * Sanitizes any backend/Firestore/web-push exception for structured Cloud Logging and diagnostics.
 * Guarantees that cron secrets, VAPID private keys, PEM private keys, push endpoints,
 * p256dh/auth subscription keys, user emails, and long tokens are NEVER emitted.
 */
export function sanitizeSchedulerError(
  err: unknown,
  extraSecretsToRedact: string[] = []
): SanitizedSchedulerError {
  const anyErr = err as any;
  const rawName = cleanStr(anyErr?.name).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'Error';

  // Normalize numeric gRPC codes (e.g., 7 -> PERMISSION_DENIED, 8 -> RESOURCE_EXHAUSTED) and string codes safely
  const rawCode = anyErr?.code;
  let code = 'SCHEDULER_TICK_ERROR';
  let safeRawCode: string | number | null = null;
  if (typeof rawCode === 'number' && Number.isInteger(rawCode)) {
    safeRawCode = rawCode;
    code = GRPC_STATUS_CODE_NAMES[rawCode] || `GRPC_${rawCode}`;
  } else {
    const strCode = cleanStr(rawCode);
    if (/^\d+$/.test(strCode) && GRPC_STATUS_CODE_NAMES[Number(strCode)]) {
      safeRawCode = Number(strCode);
      code = GRPC_STATUS_CODE_NAMES[Number(strCode)];
    } else if (strCode) {
      const cleaned = strCode.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 64);
      safeRawCode = cleaned || null;
      code = cleaned || 'SCHEDULER_TICK_ERROR';
    }
  }

  let msg = cleanStr(anyErr?.message || (typeof err === 'string' ? err : '') || 'Unexpected scheduler failure');
  msg = msg.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();

  // Strip exact runtime secrets first (defense in depth)
  const runtimeSecrets = [
    cleanStr(process.env.NOTIFICATION_CRON_SECRET),
    cleanStr(process.env.VAPID_PRIVATE_KEY),
    cleanStr(process.env.FIREBASE_PRIVATE_KEY),
    cleanStr(process.env.CLOUDINARY_API_SECRET),
    ...extraSecretsToRedact.map((s) => cleanStr(s)),
  ].filter((s) => s.length >= 8);
  for (const secret of runtimeSecrets) {
    if (msg.includes(secret)) {
      msg = msg.split(secret).join('[REDACTED_SECRET]');
    }
  }

  // Strip PEM blocks, URLs (including push subscription endpoints), bearer tokens, emails, key/value secret pairs, and high-entropy tokens
  msg = msg
    .replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, '[REDACTED_PEM]')
    .replace(/https?:\/\/[^\s'"<>]+/gi, '[REDACTED_URL]')
    .replace(/\bBearer\s+[^\s'",;]+/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(
      /\b(p256dh|auth|x-cron-secret|private_key|privateKey|vapid_private_key|endpoint)\s*[:=]\s*["']?[^\s'",}]+["']?/gi,
      '$1=[REDACTED]'
    )
    .replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, '[REDACTED_TOKEN]');

  if (msg.length > 220) {
    msg = `${msg.slice(0, 217)}...`;
  }

  const lowerMsg = msg.toLowerCase();
  if (code === 'SCHEDULER_TICK_ERROR') {
    if (lowerMsg.includes('permission_denied') || lowerMsg.includes('missing or insufficient permissions')) {
      code = 'PERMISSION_DENIED';
    } else if (lowerMsg.includes('could not load the default credentials') || lowerMsg.includes('unauthenticated')) {
      code = 'UNAUTHENTICATED';
    } else if (lowerMsg.includes('resource_exhausted') || lowerMsg.includes('quota exceeded')) {
      code = 'RESOURCE_EXHAUSTED';
    } else if (lowerMsg.includes('requires an index') || lowerMsg.includes('failed_precondition')) {
      code = 'FAILED_PRECONDITION';
    } else if (lowerMsg.includes('deadline_exceeded') || lowerMsg.includes('deadline exceeded')) {
      code = 'DEADLINE_EXCEEDED';
    } else if (lowerMsg.includes('unavailable')) {
      code = 'UNAVAILABLE';
    } else if (lowerMsg.includes('not_found') || lowerMsg.includes('database (default) does not exist')) {
      code = 'NOT_FOUND';
    }
  }

  const isPermissionOrAuthError =
    code === 'PERMISSION_DENIED' ||
    code === 'UNAUTHENTICATED' ||
    lowerMsg.includes('permission_denied') ||
    lowerMsg.includes('missing or insufficient permissions') ||
    lowerMsg.includes('could not load the default credentials');
  const isMissingIndexError =
    code === 'FAILED_PRECONDITION' && lowerMsg.includes('index');
  const isQuotaOrRateLimitError =
    code === 'RESOURCE_EXHAUSTED' ||
    lowerMsg.includes('resource_exhausted') ||
    lowerMsg.includes('quota exceeded');
  const retryable = !NON_RETRYABLE_SCHEDULER_CODES.has(code) && !isPermissionOrAuthError && !isMissingIndexError;

  return {
    name: rawName,
    code,
    firebaseErrorCode: code,
    rawErrorCode: safeRawCode,
    message: msg,
    retryable,
    isPermissionOrAuthError,
    isMissingIndexError,
    isQuotaOrRateLimitError,
  };
}

function timingSafeSecretMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const bufA = Buffer.from(provided, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const protoHeader = cleanStr(req.headers['x-forwarded-proto']).toLowerCase();
  if (!protoHeader) return false;
  const firstProto = protoHeader.split(',')[0]?.trim();
  return firstProto === 'https';
}

function hasQueryStringSecretAttempt(req: Request): boolean {
  const q = req.query || {};
  const forbiddenKeys = new Set([
    'secret',
    'cron_secret',
    'cronsecret',
    'x-cron-secret',
    'x_cron_secret',
    'token',
    'key',
    'auth',
  ]);
  for (const key of Object.keys(q)) {
    if (forbiddenKeys.has(key.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function normalizeRoleList(userDoc: Record<string, any> | null | undefined): string[] {
  const list = Array.isArray(userDoc?.roles)
    ? userDoc!.roles.map((r: any) => cleanStr(r).toLowerCase()).filter(Boolean)
    : [];
  const primary = cleanStr(userDoc?.role).toLowerCase();
  if (primary && !list.includes(primary)) list.push(primary);
  return list;
}

function buildScheduleOverridesFromDocs(params: {
  classId: string;
  dateString: string;
  overrideDocs: Array<{ id: string; data: Record<string, any> }>;
  exceptionDocs: Array<{ id: string; data: Record<string, any> }>;
}): ScheduleOverrideItem[] {
  const map = new Map<string, ScheduleOverrideItem>();

  for (const ov of params.overrideDocs) {
    const d = ov.data || {};
    const ovDate = cleanStr(d.date);
    if (ovDate && ovDate !== params.dateString) continue;
    const ovClass = cleanStr(d.classId);
    if (ovClass && !doClassSectionLabelsMatch(ovClass, { assignedClass: params.classId })) continue;
    const key = `${ovDate}_${cleanStr(d.entryId)}`;
    map.set(key, {
      ...(d as ScheduleOverrideItem),
      id: ov.id,
      classId: ovClass || params.classId,
      date: ovDate || params.dateString,
      entryId: cleanStr(d.entryId),
      type: d.type || 'cancelled',
    });
  }

  for (const exc of params.exceptionDocs) {
    const d = exc.data || {};
    const occDate = cleanStr(d.occurrenceDate);
    if (occDate !== params.dateString) continue;
    const excClass = cleanStr(d.assignedClass || d.classId);
    if (excClass && !doClassSectionLabelsMatch(excClass, { assignedClass: params.classId })) continue;
    const entryId = cleanStr(d.entryId);
    if (!entryId) continue;
    const key = `${occDate}_${entryId}`;
    const status = cleanStr(d.status).toLowerCase();
    map.set(key, {
      id: exc.id || buildDeterministicExceptionId(params.classId, occDate, entryId),
      classId: excClass || params.classId,
      date: occDate,
      entryId,
      type: status === 'cancelled' ? 'cancelled' : 'restored',
      reason: d.cancellationReason || undefined,
      cancellationReason: d.cancellationReason || null,
      cancellationNote: d.cancellationNote || null,
      cancelledByName: d.cancelledByName || undefined,
      cancelledAt: d.cancelledAt || undefined,
      exceptionId: exc.id,
    });
  }

  return Array.from(map.values());
}

export interface SchedulerTickSummary {
  success: boolean;
  dateString: string;
  karachiTime: string;
  processingDurationMs: number;
  hasMoreWork: boolean;
  pendingCount: number;
  batchStoppedByBudget: boolean;
  jobsClaimed: number;
  jobsCompleted: number;
  jobsDeferred: number;
  jobsRetried: number;
  jobsExpired: number;
  pushAcceptedByService: number;
  pushFailed: number;
  pushRemoved: number;
  pushSkippedDuplicate: number;
  evaluatedSections: number;
  morningAlertsTriggered: number;
  pre30AlertsTriggered: number;
  combinedAlertsTriggered: number;
  skippedNoClasses: number;
  skippedAlreadySent: number;
  evaluatedTeachers: number;
  teacherMorningAlertsTriggered: number;
  teacherPre30AlertsTriggered: number;
  teacherCombinedAlertsTriggered: number;
  detailsTruncated?: boolean;
  details: Array<{
    classId: string;
    hasClassesToday: boolean;
    activeCount: number;
    morningAction: string;
    pre30Action: string;
    combinedAction?: string;
    suppressedByCalendar?: boolean;
    calendarReason?: string;
  }>;
    teacherDetails: Array<{
      teacherUid: string;
      activeCount: number;
      morningAction: string;
      pre30Triggered: number;
      pre30AlreadySent: number;
      combinedAction?: string;
    }>;
    planQueueUsed?: boolean;
    readMetrics?: SchedulerTickReadMetrics;
    readBudget?: DailyReadBudgetSnapshot;
  }

function buildSectionScopeByClassKey(
  sectionDocs: Array<{ id: string; data: Record<string, any> }>
): Map<string, AcademicCalendarTargetScope> {
  const map = new Map<string, AcademicCalendarTargetScope>();
  for (const sec of sectionDocs || []) {
    const d = sec.data || {};
    const sectionId = cleanStr(d.id || sec.id);
    const classId = cleanStr(d.classId);
    const className = cleanStr(d.className);
    const sectionName = cleanStr(d.sectionName || d.name);
    const rawName = cleanStr(d.name);
    const label =
      cleanStr(d.label) ||
      (rawName && className && rawName.toLowerCase().includes(className.toLowerCase()) ? rawName : '') ||
      (className && sectionName
        ? `${className} — ${sectionName.toLowerCase().startsWith('section') ? sectionName : `Section ${sectionName}`}`
        : '');
    const scope: AcademicCalendarTargetScope = {
      classId: classId || null,
      className: className || null,
      sectionId: sectionId || null,
      sectionName: sectionName || null,
      assignedClass: label || null,
    };

    const candidateLabels = new Set<string>();
    if (label) candidateLabels.add(cleanScheduleClassKey(label));
    if (rawName) candidateLabels.add(cleanScheduleClassKey(rawName));
    if (className && sectionName) {
      candidateLabels.add(cleanScheduleClassKey(`${className} ${sectionName}`));
      candidateLabels.add(cleanScheduleClassKey(`${className} - ${sectionName}`));
      candidateLabels.add(cleanScheduleClassKey(`${className} — ${sectionName}`));
      const shortSec = sectionName.replace(/^section\s+/i, '').trim();
      if (shortSec) {
        candidateLabels.add(cleanScheduleClassKey(`${className} ${shortSec}`));
        candidateLabels.add(cleanScheduleClassKey(`${className} - Section ${shortSec}`));
        candidateLabels.add(cleanScheduleClassKey(`${className} — Section ${shortSec}`));
      }
    }
    if (sectionId) candidateLabels.add(cleanScheduleClassKey(sectionId));

    for (const key of candidateLabels) {
      if (key && !map.has(key)) {
        map.set(key, scope);
      }
    }
  }
  return map;
}

function normalizeActiveTeacherAssignmentDocs(
  docs: Array<{ id: string; data: Record<string, any> }>
): TeacherAssignmentMatchCandidate[] {
  const result: TeacherAssignmentMatchCandidate[] = [];
  for (const doc of docs) {
    const d = doc.data || {};
    const status = cleanStr(d.status || 'active').toLowerCase();
    if (status !== 'active') continue;
    if (d.isArchived === true || d.isDeleted === true) continue;
    const teacherUid = cleanStr(d.teacherUid || d.uid);
    const subjectId = cleanStr(d.subjectId || d.sectionSubjectOfferingId);
    if (!teacherUid) continue;
    result.push({
      id: doc.id,
      teacherUid,
      teacherEmail: cleanStr(d.teacherEmail).toLowerCase() || undefined,
      subjectId,
      subjectCode: cleanStr(d.subjectCode) || undefined,
      subjectName: cleanStr(d.subjectName) || undefined,
      assignedClass: cleanStr(d.assignedClass) || undefined,
      className: cleanStr(d.className) || undefined,
      sectionName: cleanStr(d.sectionName) || undefined,
      classId: cleanStr(d.classId || d.academicClassId) || undefined,
      sectionId: cleanStr(d.sectionId) || undefined,
    });
  }
  return result;
}

function normalizeRevokedTeacherAssignmentDocs(
  docs: Array<{ id: string; data: Record<string, any> }>
): TeacherAssignmentMatchCandidate[] {
  const result: TeacherAssignmentMatchCandidate[] = [];
  for (const doc of docs) {
    const d = doc.data || {};
    const status = cleanStr(d.status).toLowerCase();
    if (status !== 'revoked') continue;
    const teacherUid = cleanStr(d.teacherUid || d.uid);
    const subjectId = cleanStr(d.subjectId || d.sectionSubjectOfferingId);
    if (!teacherUid) continue;
    result.push({
      id: doc.id,
      teacherUid,
      teacherEmail: cleanStr(d.teacherEmail).toLowerCase() || undefined,
      subjectId,
      subjectCode: cleanStr(d.subjectCode) || undefined,
      subjectName: cleanStr(d.subjectName) || undefined,
      assignedClass: cleanStr(d.assignedClass) || undefined,
      className: cleanStr(d.className) || undefined,
      sectionName: cleanStr(d.sectionName) || undefined,
      classId: cleanStr(d.classId || d.academicClassId) || undefined,
      sectionId: cleanStr(d.sectionId) || undefined,
    });
  }
  return result;
}

function filterSchedulesForTeacherAssignments(params: {
  schedules: RecurringSchedule[];
  teacherUid: string;
  teacherEmail?: string;
  activeAssignments: TeacherAssignmentMatchCandidate[];
  revokedAssignments: TeacherAssignmentMatchCandidate[];
}): RecurringSchedule[] {
  const { schedules, teacherUid, teacherEmail, activeAssignments, revokedAssignments } = params;
  const activeForTeacher = activeAssignments.filter((a) => a.teacherUid === teacherUid);
  const revokedForTeacher = revokedAssignments.filter(
    (a) =>
      a.teacherUid === teacherUid ||
      (teacherEmail && cleanStr(a.teacherEmail).toLowerCase() === teacherEmail)
  );
  if (revokedForTeacher.length === 0) return schedules;

  return schedules.map((sched) => ({
    ...sched,
    items: (sched.items || []).map((item) => {
      const isRevokedSubject = revokedForTeacher.some((rev) =>
        doesScheduleEntryBelongToTeacherAssignment({
          entry: item as any,
          scheduleClassId: sched.classId,
          assignment: rev,
        })
      );
      if (!isRevokedSubject) return item;
      const hasActiveMatch = activeForTeacher.some((act) =>
        doesScheduleEntryBelongToTeacherAssignment({
          entry: item as any,
          scheduleClassId: sched.classId,
          assignment: act,
        })
      );
      if (hasActiveMatch) return item;
      return {
        ...item,
        teacherUid: undefined,
        teacherEmail: undefined,
      };
    }),
  }));
}

interface SchedulerDispatchJob {
  kind:
    | 'section_combined'
    | 'section_morning'
    | 'section_pre30'
    | 'teacher_combined'
    | 'teacher_morning'
    | 'teacher_pre30';
  primaryKey: string;
  claimDocs: Array<{ key: string; doc: Record<string, any> }>;
  dateString: string;
  sectionLabel: string;
  classKey: string;
  sectionId?: string | null;
  classId?: string | null;
  teacherUid?: string;
  docIdPrefix: string;
  eventType: string;
  title: string;
  body: string;
  url: string;
  actionTab: string;
  subjectId?: string | null;
  subjectName?: string | null;
  subjectCode?: string | null;
  extraFields: Record<string, any>;
  getRecipients: () => Array<{ uid: string; email?: string; role?: string }>;
  onStatusUpdate: (status: string) => void;
}

type ClaimJobResult =
  | { claimed: true; isRetry: boolean; isLeaseReclaim: boolean; prevRetryCount: number }
  | {
      claimed: false;
      reason: 'already_sent' | 'already_processing' | 'retry_backoff' | 'expired';
    };

export function createScheduleNotificationController(options: ScheduleNotificationHandlerOptions) {
  const { authenticate, db } = options;
  const getNow = options.now || (() => Date.now());
  const isProduction = options.isProduction ?? process.env.NODE_ENV === 'production';
  const requireHttps = options.requireHttps ?? isProduction;
  const maxProcessingMs = Math.max(250, options.maxProcessingMs ?? DEFAULT_SCHEDULER_MAX_PROCESSING_MS);
  const maxJobsPerTick = Math.max(1, options.maxJobsPerTick ?? DEFAULT_SCHEDULER_MAX_JOBS_PER_TICK);
  const maxDevicesPerTick = Math.max(1, options.maxDevicesPerTick ?? DEFAULT_SCHEDULER_MAX_DEVICES_PER_TICK);
  const pushConcurrency = Math.max(1, Math.min(20, options.pushConcurrency ?? DEFAULT_SCHEDULER_PUSH_CONCURRENCY));
  const leaseDurationMs = Math.max(1_000, options.leaseDurationMs ?? DEFAULT_SCHEDULER_LEASE_DURATION_MS);
  const maxRetryAttempts = Math.max(1, options.maxRetryAttempts ?? DEFAULT_SCHEDULER_MAX_RETRY_ATTEMPTS);
  const retryBaseDelayMs = Math.max(1_000, options.retryBaseDelayMs ?? DEFAULT_SCHEDULER_RETRY_BASE_DELAY_MS);
  const rateLimitMaxPerMinute = Math.max(
    1,
    options.rateLimitMaxPerMinute ?? DEFAULT_SCHEDULER_RATE_LIMIT_MAX_PER_MIN
  );
  const rateLimitWindowMs = Math.max(1_000, options.rateLimitWindowMs ?? DEFAULT_SCHEDULER_RATE_LIMIT_WINDOW_MS);
  const metadataCacheTtlMs = Math.max(
    0,
    options.metadataCacheTtlMs ?? (isProduction ? 5 * 60 * 1000 : 0)
  );
  const runtimeStateWriteIntervalMs = Math.max(
    0,
    options.runtimeStateWriteIntervalMs ?? (isProduction ? 5 * 60 * 1000 : 0)
  );
  const enablePlanQueue = options.enablePlanQueue ?? isProduction;
  const planHorizonDays = Math.max(
    MIN_PLAN_HORIZON_DAYS,
    Math.min(MAX_PLAN_HORIZON_DAYS, Math.floor(options.planHorizonDays ?? DEFAULT_PLAN_HORIZON_DAYS))
  );
  const readBudgetTracker = new DailyReadBudgetTracker({
    dailyQuota: options.dailyReadQuota ?? DEFAULT_SPARK_DAILY_READ_QUOTA,
  });
  let lastTickReadMetrics: SchedulerTickReadMetrics | null = null;
  let cachedPlanMeta: { fetchedAtMs: number; meta: NotificationPlanMetaDoc | null } | null = null;

  const safeRuntimeDiagnostics: Record<string, any> = {
    projectId: cleanStr(options.runtimeDiagnostics?.projectId) || null,
    databaseId: cleanStr(options.runtimeDiagnostics?.databaseId) || '(default)',
    firestoreMode:
      cleanStr(options.runtimeDiagnostics?.firestoreMode) ||
      (options.hasAdminDb === false ? 'rest_fallback' : 'admin_sdk'),
    credentialSource: cleanStr(options.runtimeDiagnostics?.credentialSource) || null,
    cloudRunDetected: Boolean(options.runtimeDiagnostics?.cloudRunDetected),
    serviceName: cleanStr(options.runtimeDiagnostics?.serviceName || process.env.K_SERVICE) || null,
    revisionName: cleanStr(options.runtimeDiagnostics?.revisionName || process.env.K_REVISION) || null,
  };

  const mirroredSchedulesByClassKey = new Map<string, RecurringSchedule>();
  const localTeacherReminderCooldowns = new Map<string, number>();
  const tickRateLimitHits = new Map<string, number[]>();

  let cachedConfigDocs: { fetchedAtMs: number; docs: Array<{ id: string; data: Record<string, any> }> } | null = null;
  let cachedSectionDocs: { fetchedAtMs: number; docs: Array<{ id: string; data: Record<string, any> }> } | null = null;
  let cachedCalendarBundle: {
    fetchedAtMs: number;
    bundle: Awaited<ReturnType<typeof loadAcademicCalendarBundle>>;
  } | null = null;
  let lastRuntimeStatePersistMs = 0;
  let lastPersistedTickStatus: SchedulerHealthSnapshot['lastSchedulerTickStatus'] | null = null;
  let lastPersistedPendingCount: number | null = null;

  function invalidateMetadataCache() {
    cachedConfigDocs = null;
    cachedSectionDocs = null;
    cachedCalendarBundle = null;
    cachedPlanMeta = null;
  }

  async function loadCachedOrFreshSectionDocsRoute(idToken?: string) {
    const nowWall = Date.now();
    if (
      metadataCacheTtlMs > 0 &&
      cachedSectionDocs &&
      nowWall - cachedSectionDocs.fetchedAtMs < metadataCacheTtlMs
    ) {
      return cachedSectionDocs.docs;
    }
    const docs = await listAllDocsPaginated(db, 'sections', idToken || '');
    if (metadataCacheTtlMs > 0) {
      cachedSectionDocs = { fetchedAtMs: nowWall, docs };
    }
    return docs;
  }

  async function loadCachedOrFreshCalendarBundleRoute(idToken?: string) {
    const nowWall = Date.now();
    if (
      metadataCacheTtlMs > 0 &&
      cachedCalendarBundle &&
      nowWall - cachedCalendarBundle.fetchedAtMs < metadataCacheTtlMs
    ) {
      return cachedCalendarBundle.bundle;
    }
    const bundle = await loadAcademicCalendarBundle(db, idToken);
    if (metadataCacheTtlMs > 0) {
      cachedCalendarBundle = { fetchedAtMs: nowWall, bundle };
    }
    return bundle;
  }

  let healthSnapshot: SchedulerHealthSnapshot = {
    schedulerMode: 'external_cron_job',
    schedulerAuthMode: resolveSchedulerAuthMode(options.schedulerAuthMode),
    schedulerAuthConfigured:
      resolveSchedulerAuthMode(options.schedulerAuthMode) === 'secret' &&
      isValidConfiguredCronSecret(options.cronSecret ?? process.env.NOTIFICATION_CRON_SECRET),
    clientPollingAuthoritative: false,
    lastSuccessfulSchedulerTickAt: null,
    lastSchedulerTickStatus: 'idle',
    pendingSchedulerWorkCount: 0,
    lastSchedulerProcessingDurationMs: null,
    lastSchedulerErrorStage: null,
    lastSchedulerErrorCode: null,
    lastSchedulerCorrelationId: null,
  };

  function emitStructuredLog(
    event: string,
    fields: Record<string, any>,
    level: 'info' | 'warn' | 'error' = 'info'
  ) {
    const safeEntry = {
      component: 'notification_scheduler',
      severity: level === 'error' ? 'ERROR' : level === 'warn' ? 'WARNING' : 'INFO',
      event,
      timestamp: new Date(getNow()).toISOString(),
      ...fields,
    };
    if (options.onLog) {
      options.onLog(safeEntry);
      return;
    }
    if (process.env.NODE_ENV !== 'test') {
      if (level === 'error') {
        console.error(JSON.stringify(safeEntry));
      } else if (level === 'warn') {
        console.warn(JSON.stringify(safeEntry));
      } else {
        console.info(JSON.stringify(safeEntry));
      }
    }
  }

  function getHealthSnapshot(): SchedulerHealthSnapshot {
    const authMode = resolveSchedulerAuthMode(options.schedulerAuthMode);
    const configuredSecret = cleanStr(options.cronSecret ?? process.env.NOTIFICATION_CRON_SECRET);
    return {
      ...healthSnapshot,
      schedulerMode: 'external_cron_job',
      schedulerAuthMode: authMode,
      schedulerAuthConfigured: authMode === 'secret' && isValidConfiguredCronSecret(configuredSecret),
      clientPollingAuthoritative: false,
    };
  }

  function checkTickRateLimit(clientIp: string, nowMs: number): boolean {
    const key = clientIp || 'unknown';
    const recent = (tickRateLimitHits.get(key) || []).filter((ts) => nowMs - ts < rateLimitWindowMs);
    if (recent.length >= rateLimitMaxPerMinute) {
      tickRateLimitHits.set(key, recent);
      return false;
    }
    recent.push(nowMs);
    tickRateLimitHits.set(key, recent);
    if (tickRateLimitHits.size > 2000) {
      for (const [k, list] of tickRateLimitHits.entries()) {
        if (list.every((ts) => nowMs - ts >= rateLimitWindowMs)) tickRateLimitHits.delete(k);
      }
    }
    return true;
  }

  async function resolveAllPublishedSchedulesFromDocs(
    schedDocs: Array<{ id: string; data: Record<string, any> }>,
    configDocs: Array<{ id: string; data: Record<string, any> }>
  ): Promise<RecurringSchedule[]> {
    const byClassKey = new Map<string, RecurringSchedule>();
    const draftClassKeys = new Set<string>();

    // 1. Authoritative CR-published `schedules` collection always takes precedence.
    // Draft documents in `schedules` explicitly block stale mirrors from firing reminders.
    for (const doc of schedDocs) {
      const d = doc.data || {};
      const classId = cleanStr(d.classId);
      if (!classId || !Array.isArray(d.items)) continue;
      const key = cleanScheduleClassKey(classId);
      const status = cleanStr(d.status).toLowerCase();
      if (status === 'draft') {
        draftClassKeys.add(key);
        mirroredSchedulesByClassKey.delete(key);
        continue;
      }
      const published: RecurringSchedule = {
        id: doc.id,
        classId,
        status: 'published',
        semester: d.semester,
        startDate: d.startDate,
        endDate: d.endDate,
        items: d.items,
      };
      byClassKey.set(key, published);
      mirroredSchedulesByClassKey.set(key, published);
    }

    // 2. Fallback to mirrored `scheduleNotificationConfigs` only when no authoritative
    //    `schedules` doc exists and the section is not currently marked draft.
    for (const doc of configDocs) {
      const d = doc.data || {};
      const classId = cleanStr(d.classId);
      if (!classId || !Array.isArray(d.items)) continue;
      const status = cleanStr(d.status).toLowerCase();
      if (status === 'draft') continue;
      const key = cleanScheduleClassKey(classId);
      if (draftClassKeys.has(key) || byClassKey.has(key)) continue;
      byClassKey.set(key, {
        id: cleanStr(d.scheduleId || `schedule_${key}`),
        classId,
        status: 'published',
        semester: d.semester,
        startDate: d.startDate,
        endDate: d.endDate,
        items: d.items,
      });
    }

    // 3. Finally include in-memory mirrored schedules not yet seen (excluding drafts)
    for (const [k, s] of mirroredSchedulesByClassKey.entries()) {
      if (s.status === 'draft' || draftClassKeys.has(k) || byClassKey.has(k)) continue;
      byClassKey.set(k, s);
    }

    return Array.from(byClassKey.values());
  }

  async function resolveAllPublishedSchedules(idToken: string): Promise<RecurringSchedule[]> {
    const [schedDocs, configDocs] = await Promise.all([
      listAllDocsPaginated(db, 'schedules', idToken),
      listAllDocsPaginated(db, 'scheduleNotificationConfigs', idToken),
    ]);
    return resolveAllPublishedSchedulesFromDocs(schedDocs, configDocs);
  }

  /**
   * Authoritative section recipient resolution using preloaded paginated Firestore collections.
   * SECURITY: NEVER reads or trusts `pushSubscriptions` metadata (`role`, `classId`, `sectionId`,
   * `assignedClass`, `isCR`, `isGR`) as authorization.
   */
  function resolveRecipientsForScheduleSectionFromSnapshot(params: {
    sectionLabel: string;
    sectionId?: string;
    className?: string;
    sectionName?: string;
    enrollments: Array<{ id: string; data: Record<string, any> }>;
    usersByUid: Map<string, Record<string, any>>;
    crAssignments: Array<{ id: string; data: Record<string, any> }>;
    grAssignments: Array<{ id: string; data: Record<string, any> }>;
  }): Array<{ uid: string; email?: string; role?: string }> {
    const resolved = resolveActiveSectionRecipients({
      sectionContext: {
        sectionId: params.sectionId || '',
        className: params.className || '',
        sectionName: params.sectionName || '',
        assignedClass: params.sectionLabel,
      },
      enrollments: params.enrollments,
      usersByUid: params.usersByUid,
      activeCrAssignments: params.crAssignments,
      activeGrAssignments: params.grAssignments,
    });

    const mergedByUid = new Map<string, { uid: string; email?: string; role?: string }>();
    for (const r of resolved.recipients) {
      const uid = cleanStr(r.uid);
      if (!uid || mergedByUid.has(uid)) continue;
      const userDoc = params.usersByUid.get(uid);
      if (userDoc && !isAccountEligible(userDoc)) continue;
      // Transferred-student protection: if user's current sectionId or assignedClass explicitly points elsewhere, skip
      const currentSectionId = cleanStr(userDoc?.sectionId);
      if (
        params.sectionId &&
        currentSectionId &&
        currentSectionId.toLowerCase() !== params.sectionId.toLowerCase()
      ) {
        continue;
      }
      const currentAssignedClass = cleanStr(userDoc?.assignedClass);
      if (
        params.sectionLabel &&
        currentAssignedClass &&
        !doClassSectionLabelsMatch(params.sectionLabel, { assignedClass: currentAssignedClass })
      ) {
        continue;
      }
      mergedByUid.set(uid, { uid, email: r.email, role: r.role });
    }

    return Array.from(mergedByUid.values());
  }

  function isTerminalSuccessStatus(status: string): boolean {
    const s = cleanStr(status).toLowerCase();
    return s === 'accepted_by_push_service' || s === 'sent';
  }

  async function claimOrLeaseSchedulerJob(params: {
    claimDocs: Array<{ key: string; doc: Record<string, any> }>;
    nowMs: number;
    leaseOwnerId: string;
    idToken: string;
    activeDb?: PushDbAdapter;
  }): Promise<ClaimJobResult> {
    const { claimDocs, nowMs, leaseOwnerId, idToken } = params;
    const targetDb = params.activeDb || db;
    if (claimDocs.length === 0) return { claimed: false, reason: 'expired' };
    const nowIso = new Date(nowMs).toISOString();
    const leaseExpiresAtMs = nowMs + leaseDurationMs;
    const primaryKey = claimDocs[0].key;

    const evaluateAndApply = async (
      getExisting: (key: string) => Promise<Record<string, any> | null>,
      writeDoc: (key: string, data: Record<string, any>) => Promise<void>
    ): Promise<ClaimJobResult> => {
      const existingByKey = new Map<string, Record<string, any> | null>();
      for (const entry of claimDocs) {
        existingByKey.set(entry.key, await getExisting(entry.key));
      }

      const primaryExisting = existingByKey.get(primaryKey) || null;
      let isRetry = false;
      let isLeaseReclaim = false;
      let prevRetryCount = Number(primaryExisting?.retryCount || 0);

      // Inspect companion keys first (e.g., for combined alerts ensure morning/pre30 weren't already sent separately)
      for (let i = 1; i < claimDocs.length; i += 1) {
        const compKey = claimDocs[i].key;
        const compDoc = existingByKey.get(compKey);
        if (!compDoc) continue;
        const compStatus = cleanStr(compDoc.status).toLowerCase();
        const coveredByThis = cleanStr(compDoc.coveredByCombinedKey) === primaryKey;
        if (!coveredByThis && isTerminalSuccessStatus(compStatus)) {
          return { claimed: false, reason: 'already_sent' };
        }
        if (
          !coveredByThis &&
          (compStatus === 'processing' || compStatus === 'claimed') &&
          Number(compDoc.leaseExpiresAtMs || 0) > nowMs
        ) {
          return { claimed: false, reason: 'already_processing' };
        }
      }

      if (primaryExisting) {
        const status = cleanStr(primaryExisting.status).toLowerCase();
        if (isTerminalSuccessStatus(status)) {
          return { claimed: false, reason: 'already_sent' };
        }
        if (status === 'expired') {
          return { claimed: false, reason: 'expired' };
        }
        if (status === 'processing' || status === 'claimed') {
          const existingLeaseExp = Number(primaryExisting.leaseExpiresAtMs || 0);
          // Legacy 'claimed' docs without leaseExpiresAtMs treated as active for leaseDurationMs from createdAt/updatedAt
          const effectiveLeaseExp =
            existingLeaseExp > 0
              ? existingLeaseExp
              : Date.parse(cleanStr(primaryExisting.updatedAt || primaryExisting.createdAt)) + leaseDurationMs;
          if (Number.isFinite(effectiveLeaseExp) && effectiveLeaseExp > nowMs) {
            return { claimed: false, reason: 'already_processing' };
          }
          isLeaseReclaim = true;
        } else if (status === 'failed') {
          if (prevRetryCount >= maxRetryAttempts) {
            await writeDoc(primaryKey, {
              ...primaryExisting,
              status: 'expired',
              leaseExpiresAtMs: 0,
              updatedAt: nowIso,
            });
            return { claimed: false, reason: 'expired' };
          }
          const nextRetryAtMs = Number(primaryExisting.nextRetryAtMs || 0);
          if (nextRetryAtMs > nowMs) {
            return { claimed: false, reason: 'retry_backoff' };
          }
          isRetry = true;
        } else if (status === 'pending') {
          isRetry = prevRetryCount > 0;
        }
      }

      for (const entry of claimDocs) {
        const prev = existingByKey.get(entry.key);
        await writeDoc(entry.key, {
          ...(prev || {}),
          ...entry.doc,
          id: entry.key,
          status: 'processing' as SchedulerJobStatus,
          leaseOwnerId,
          leaseAcquiredAtMs: nowMs,
          leaseExpiresAtMs,
          retryCount: prevRetryCount,
          attemptCount: Number(prev?.attemptCount || 0) + 1,
          createdAt: cleanStr(prev?.createdAt) || nowIso,
          updatedAt: nowIso,
        });
      }

      return { claimed: true, isRetry, isLeaseReclaim, prevRetryCount };
    };

    if (typeof targetDb.runTransaction === 'function') {
      return targetDb.runTransaction(idToken, async (tx) =>
        evaluateAndApply(
          (key) => tx.getDoc('notificationSchedulerLog', key),
          (key, data) => tx.setDoc('notificationSchedulerLog', key, data)
        )
      );
    }

    return evaluateAndApply(
      (key) => targetDb.getDoc('notificationSchedulerLog', key, idToken).catch(() => null),
      (key, data) => targetDb.setDoc('notificationSchedulerLog', key, data, idToken)
    );
  }

  async function persistDeferredPendingJob(
    claimDocs: Array<{ key: string; doc: Record<string, any> }>,
    nowMs: number,
    idToken: string
  ): Promise<boolean> {
    if (claimDocs.length === 0) return false;
    const primary = claimDocs[0];
    const nowIso = new Date(nowMs).toISOString();
    const existing = await db.getDoc('notificationSchedulerLog', primary.key, idToken).catch(() => null);
    if (existing) {
      const s = cleanStr(existing.status).toLowerCase();
      if (isTerminalSuccessStatus(s) || s === 'expired') return false;
      if (s === 'processing' && Number(existing.leaseExpiresAtMs || 0) > nowMs) return false;
      return true;
    }
    await db
      .setDoc(
        'notificationSchedulerLog',
        primary.key,
        {
          ...primary.doc,
          id: primary.key,
          status: 'pending' as SchedulerJobStatus,
          leaseExpiresAtMs: 0,
          retryCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        idToken
      )
      .catch(() => {});
    return true;
  }

  async function finalizeSchedulerJobOutcome(params: {
    claimDocs: Array<{ key: string; doc: Record<string, any> }>;
    status: SchedulerJobStatus;
    nowMs: number;
    idToken: string;
    extra: Record<string, any>;
    activeDb?: PushDbAdapter;
  }): Promise<void> {
    const targetDb = params.activeDb || db;
    const nowIso = new Date(params.nowMs).toISOString();
    const targets =
      params.status === 'accepted_by_push_service' ? params.claimDocs : [params.claimDocs[0]];
    for (const entry of targets) {
      const existing = await targetDb.getDoc('notificationSchedulerLog', entry.key, params.idToken).catch(() => null);
      await targetDb
        .setDoc(
          'notificationSchedulerLog',
          entry.key,
          {
            ...(existing || {}),
            ...entry.doc,
            id: entry.key,
            status: params.status,
            leaseExpiresAtMs: 0,
            updatedAt: nowIso,
            ...(params.status === 'accepted_by_push_service' ? { firedAt: nowIso } : {}),
            ...params.extra,
          },
          params.idToken
        )
        .catch(() => {});
    }
  }

  function hasPlanContentChanged(
    prev: NotificationDailyPlan | null,
    next: NotificationDailyPlan
  ): boolean {
    if (!prev) return true;
    return (
      prev.status !== next.status ||
      prev.nextActionAtMs !== next.nextActionAtMs ||
      prev.morningDueAtMs !== next.morningDueAtMs ||
      prev.academicClassId !== next.academicClassId ||
      prev.sectionId !== next.sectionId ||
      prev.hasClasses !== next.hasClasses ||
      prev.activeCount !== next.activeCount ||
      prev.morningStatus !== next.morningStatus ||
      prev.pre30Status !== next.pre30Status ||
      prev.combinedStatus !== next.combinedStatus ||
      prev.timetableVersion !== next.timetableVersion ||
      Boolean(prev.suppressedByCalendar) !== Boolean(next.suppressedByCalendar) ||
      (prev.calendarReason || null) !== (next.calendarReason || null) ||
      prev.morningJobKey !== next.morningJobKey ||
      prev.pre30JobKey !== next.pre30JobKey ||
      prev.combinedJobKey !== next.combinedJobKey ||
      prev.firstClass?.subjectId !== next.firstClass?.subjectId ||
      prev.firstClass?.startTime !== next.firstClass?.startTime ||
      prev.firstClass?.endTime !== next.firstClass?.endTime ||
      prev.firstClass?.room !== next.firstClass?.room ||
      prev.firstClass?.subjectName !== next.firstClass?.subjectName
    );
  }

  /**
   * Builds/maintains bounded future horizon plans (`notificationDailyPlans`) and authorized
   * `sectionNotificationIndexes` for all published sections & active teachers.
   * - Guards concurrent cold starts with a transactional `planBuildLease`
   * - Preloads existing horizon plans via 1 indexed query (`dateString >= today`)
   * - Skips rewriting unchanged plans & unchanged `sectionNotificationIndexes`
   * - Writes in bounded batches (`maxWritesPerPass`, `deadlineMs`) and resumes safely on partial failure
   * - Preserves all already-completed notification statuses and idempotency history
   */
  async function rebuildAllDailyPlans(
    idToken = '',
    activeDb: PushDbAdapter = db,
    opts?: {
      skipIfAlreadyBuiltToday?: boolean;
      bypassLease?: boolean;
      maxWritesPerPass?: number;
      deadlineMs?: number;
    }
  ): Promise<{
    builtForDate: string;
    horizonDays: number;
    sectionPlansWritten: number;
    teacherPlansWritten: number;
    sectionIndexesWritten: number;
    complete: boolean;
    resumedFromPartial: boolean;
    skippedLocked: boolean;
  }> {
    const nowMs = getNow();
    const nowIso = new Date(nowMs).toISOString();
    const karachi = getKarachiDateTime(new Date(nowMs));
    const horizonDates = enumerateHorizonDates(karachi.dateString, planHorizonDays);
    const horizonEndDate = horizonDates[horizonDates.length - 1] || karachi.dateString;
    const leaseOwnerId = `planbuild_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
    const leaseTtlMs = 45_000;
    let leaseAcquired = false;
    let priorMeta: NotificationPlanMetaDoc | null = null;

    if (!opts?.bypassLease && typeof activeDb.runTransaction === 'function') {
      const leaseRes = await activeDb.runTransaction(idToken, async (tx) => {
        const [leaseDoc, metaDoc] = await Promise.all([
          tx.getDoc('notificationSchedulerState', 'planBuildLease'),
          tx.getDoc('notificationSchedulerState', 'planMeta'),
        ]);
        const typedMeta = (metaDoc || null) as NotificationPlanMetaDoc | null;
        if (
          opts?.skipIfAlreadyBuiltToday &&
          typedMeta &&
          cleanStr(typedMeta.builtForDate) === karachi.dateString &&
          typedMeta.studentMorningMinutes === SCHEDULE_MORNING_SUMMARY_MINUTES_PKT &&
          typedMeta.complete !== false
        ) {
          return { status: 'already_built' as const, meta: typedMeta };
        }
        if (
          leaseDoc &&
          cleanStr(leaseDoc.status) === 'running' &&
          Number(leaseDoc.leaseExpiresAtMs || 0) > nowMs
        ) {
          return { status: 'locked' as const, meta: typedMeta };
        }
        await tx.setDoc('notificationSchedulerState', 'planBuildLease', {
          id: 'planBuildLease',
          status: 'running',
          ownerId: leaseOwnerId,
          builtForDate: karachi.dateString,
          leaseAcquiredAtMs: nowMs,
          leaseExpiresAtMs: nowMs + leaseTtlMs,
          updatedAt: nowIso,
        });
        return { status: 'acquired' as const, meta: typedMeta };
      });

      priorMeta = leaseRes.meta;
      if (leaseRes.status === 'already_built') {
        if (priorMeta) {
          cachedPlanMeta = { fetchedAtMs: Date.now(), meta: priorMeta };
        }
        return {
          builtForDate: karachi.dateString,
          horizonDays: planHorizonDays,
          sectionPlansWritten: 0,
          teacherPlansWritten: 0,
          sectionIndexesWritten: 0,
          complete: true,
          resumedFromPartial: false,
          skippedLocked: false,
        };
      }
      if (leaseRes.status === 'locked') {
        return {
          builtForDate: karachi.dateString,
          horizonDays: planHorizonDays,
          sectionPlansWritten: 0,
          teacherPlansWritten: 0,
          sectionIndexesWritten: 0,
          complete: false,
          resumedFromPartial: false,
          skippedLocked: true,
        };
      }
      leaseAcquired = true;
    } else {
      priorMeta = (await activeDb
        .getDoc('notificationSchedulerState', 'planMeta', idToken)
        .catch(() => null)) as NotificationPlanMetaDoc | null;
    }

    const resumedFromPartial = Boolean(
      priorMeta &&
        cleanStr(priorMeta.builtForDate) === karachi.dateString &&
        priorMeta.complete === false
    );

    try {
      const [
        schedDocs,
        configDocs,
        sectionDocs,
        calendarBundle,
        overrideDocs,
        exceptionDocs,
        teacherAssignmentDocs,
        legacyTeacherAssignmentDocs,
        userDocs,
        enrollmentDocs,
        crAssignmentDocs,
        grAssignmentDocs,
        todayLogDocs,
        existingHorizonPlanDocs,
        existingIndexDocs,
      ] = await Promise.all([
        listAllDocsPaginated(activeDb, 'schedules', idToken),
        listAllDocsPaginated(activeDb, 'scheduleNotificationConfigs', idToken),
        listAllDocsPaginated(activeDb, 'sections', idToken),
        loadAcademicCalendarBundle(activeDb, idToken),
        activeDb.queryDocs
          ? activeDb.queryDocs('scheduleOverrides', [
              { field: 'date', op: 'GREATER_THAN_OR_EQUAL', value: karachi.dateString },
              { field: 'date', op: 'LESS_THAN_OR_EQUAL', value: horizonEndDate },
            ], idToken, Number.MAX_SAFE_INTEGER)
          : listAllDocsPaginated(activeDb, 'scheduleOverrides', idToken),
        typeof activeDb.queryDocs === 'function'
          ? activeDb
              .queryDocs(
                'classScheduleExceptions',
                [
                  { field: 'occurrenceDate', op: 'GREATER_THAN_OR_EQUAL', value: karachi.dateString },
                  { field: 'occurrenceDate', op: 'LESS_THAN_OR_EQUAL', value: horizonEndDate },
                ],
                idToken,
                Number.MAX_SAFE_INTEGER
              )
          : listAllDocsPaginated(activeDb, 'classScheduleExceptions', idToken),
        listAllDocsPaginated(activeDb, 'subjectTeacherAssignments', idToken),
        listAllDocsPaginated(activeDb, 'teacherAssignments', idToken),
        listAllDocsPaginated(activeDb, 'users', idToken),
        listAllDocsPaginated(activeDb, 'studentEnrollments', idToken),
        listAllDocsPaginated(activeDb, 'crAssignments', idToken),
        listAllDocsPaginated(activeDb, 'grAssignments', idToken),
        typeof activeDb.queryDocs === 'function'
          ? activeDb
              .queryDocs(
                'notificationSchedulerLog',
                [{ field: 'dateString', op: 'EQUAL', value: karachi.dateString }],
                idToken,
                1000
              )
              .catch(() => [])
          : listAllDocsPaginated(activeDb, 'notificationSchedulerLog', idToken),
        typeof activeDb.queryDocs === 'function'
          ? activeDb
              .queryDocs(
                'notificationDailyPlans',
                [
                  { field: 'dateString', op: 'GREATER_THAN_OR_EQUAL', value: karachi.dateString },
                  { field: 'dateString', op: 'LESS_THAN_OR_EQUAL', value: horizonEndDate },
                ],
                idToken,
                Number.MAX_SAFE_INTEGER
              )
          : listAllDocsPaginated(activeDb, 'notificationDailyPlans', idToken),
        listAllDocsPaginated(activeDb, 'sectionNotificationIndexes', idToken).catch(() => []),
      ]);

      const publishedSchedules = await resolveAllPublishedSchedulesFromDocs(schedDocs, configDocs);
      const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);
      const calendarVersion = computeCalendarVersion(calendarBundle);
      const existingLogsByKey = new Map<string, Record<string, any>>();
      for (const d of todayLogDocs) {
        existingLogsByKey.set(d.id, d.data || {});
      }

      const existingPlansById = new Map<string, NotificationDailyPlan>();
      for (const d of existingHorizonPlanDocs) {
        const normalized = normalizePlanFromFirestore(d.id, d.data);
        if (normalized) {
          existingPlansById.set(d.id, normalized);
        }
      }

      const existingIndexesByClassKey = new Map<string, SectionNotificationIndexDoc>();
      for (const d of existingIndexDocs) {
        if (d.data) {
          existingIndexesByClassKey.set(d.id, {
            ...(d.data as SectionNotificationIndexDoc),
            id: d.id,
          });
        }
      }

      const usersByUid = new Map<string, Record<string, any>>();
      const usersByEmail = new Map<string, { uid: string; email: string; revoked: boolean }>();
      for (const u of userDocs) {
        const d = u.data || {};
        const uid = cleanStr(d.uid || u.id);
        const email = cleanStr(d.email).toLowerCase();
        if (uid) usersByUid.set(uid, { ...d, uid });
        const status = cleanStr(d.status || 'active').toLowerCase();
        const revoked =
          cleanStr(d.teacherStatus).toLowerCase() === 'revoked' ||
          status === 'suspended' ||
          status === 'deleted' ||
          status === 'inactive' ||
          d.isDeleted === true ||
          d.disabled === true;
        if (email) usersByEmail.set(email, { uid, email, revoked });
      }

      type PendingWrite = {
        collection: 'sectionNotificationIndexes' | 'notificationDailyPlans';
        docId: string;
        data: Record<string, any>;
        kind: 'index' | 'section_plan' | 'teacher_plan';
      };
      const pendingWrites: PendingWrite[] = [];
      let totalIndexCount = 0;

      // 1. Evaluate section recipient indexes & section daily plans over bounded horizon
      for (const sched of publishedSchedules) {
        const classKey = cleanScheduleClassKey(sched.classId);
        const sectionScope = sectionScopeByClassKey.get(classKey) || null;
        const existingIndex = existingIndexesByClassKey.get(classKey) || null;

        const computedIndex = await syncSectionNotificationIndex({
          db: activeDb,
          idToken,
          sectionLabel: sched.classId,
          sectionScope,
          nowMs,
          existingIndex,
          skipWrite: true,
          preloaded: {
            usersByUid,
            enrollments: enrollmentDocs,
            crAssignments: crAssignmentDocs,
            grAssignments: grAssignmentDocs,
          },
        });
        totalIndexCount += 1;

        const indexChanged =
          !existingIndex ||
          existingIndex.version !== computedIndex.version ||
          existingIndex.sectionLabel !== computedIndex.sectionLabel ||
          (existingIndex.sectionId || null) !== (computedIndex.sectionId || null) ||
          (existingIndex.academicClassId || null) !== (computedIndex.academicClassId || null);

        if (indexChanged) {
          pendingWrites.push({
            collection: 'sectionNotificationIndexes',
            docId: classKey,
            data: computedIndex,
            kind: 'index',
          });
        }

        for (const dateString of horizonDates) {
          const planId = buildSectionPlanDocId(classKey, dateString);
          const existingPlan = existingPlansById.get(planId) || null;
          const overrides = buildScheduleOverridesFromDocs({
            classId: sched.classId,
            dateString,
            overrideDocs,
            exceptionDocs,
          });
          const nextPlan = computeSectionDailyPlan({
            schedule: sched,
            dateString,
            overrides,
            sectionScope,
            calendarBundle,
            calendarVersion,
            nowMs,
            existingPlan,
            existingLogsByKey: dateString === karachi.dateString ? existingLogsByKey : undefined,
          });
          if (hasPlanContentChanged(existingPlan, nextPlan)) {
            pendingWrites.push({
              collection: 'notificationDailyPlans',
              docId: planId,
              data: nextPlan,
              kind: 'section_plan',
            });
          }
        }
      }

      // Also suppress pending plans for explicit draft schedules
      for (const doc of schedDocs) {
        const d = doc.data || {};
        if (cleanStr(d.status).toLowerCase() !== 'draft') continue;
        const classId = cleanStr(d.classId);
        if (!classId) continue;
        const classKey = cleanScheduleClassKey(classId);
        for (const dateString of horizonDates) {
          const planId = buildSectionPlanDocId(classKey, dateString);
          const existingPlan = existingPlansById.get(planId) || null;
          if (existingPlan && existingPlan.status === 'pending') {
            pendingWrites.push({
              collection: 'notificationDailyPlans',
              docId: planId,
              data: {
                ...existingPlan,
                status: 'no_classes',
                nextActionAt: null,
                nextActionAtMs: null,
                hasClasses: false,
                updatedAt: nowIso,
              },
              kind: 'section_plan',
            });
          }
        }
      }

      // 2. Evaluate teacher daily plans over bounded horizon
      const allRawTeacherAssignments = [
        ...teacherAssignmentDocs,
        ...legacyTeacherAssignmentDocs,
      ];
      const activeAssignments = normalizeActiveTeacherAssignmentDocs(allRawTeacherAssignments);
      const revokedAssignments = normalizeRevokedTeacherAssignmentDocs(allRawTeacherAssignments);
      const teachersByUid = new Map<string, { uid: string; email: string; fromAssignment: boolean }>();
      for (const a of activeAssignments) {
        if (a.teacherUid && !teachersByUid.has(a.teacherUid)) {
          const uDoc = usersByUid.get(a.teacherUid);
          if (!uDoc || isUserTeacherStatusActive(uDoc)) {
            teachersByUid.set(a.teacherUid, {
              uid: a.teacherUid,
              email: cleanStr(a.teacherEmail || uDoc?.email).toLowerCase(),
              fromAssignment: true,
            });
          }
        }
      }
      for (const sched of publishedSchedules) {
        for (const item of sched.items || []) {
          const itemUid = cleanStr(item.teacherUid);
          const itemEmail = cleanStr(item.teacherEmail).toLowerCase();
          if (itemUid) {
            const uDoc = usersByUid.get(itemUid);
            if (uDoc && (!isAccountEligible(uDoc) || cleanStr(uDoc.teacherStatus).toLowerCase() === 'revoked')) {
              continue;
            }
            if (!teachersByUid.has(itemUid)) {
              teachersByUid.set(itemUid, { uid: itemUid, email: itemEmail, fromAssignment: false });
            }
          } else if (itemEmail) {
            const uRec = usersByEmail.get(itemEmail);
            if (uRec && uRec.uid && !uRec.revoked && !teachersByUid.has(uRec.uid)) {
              teachersByUid.set(uRec.uid, { uid: uRec.uid, email: uRec.email, fromAssignment: false });
            }
          }
        }
      }

      for (const dateString of horizonDates) {
        const overridesByClassKey = new Map<string, ScheduleOverrideItem[]>();
        for (const sched of publishedSchedules) {
          const classKey = cleanScheduleClassKey(sched.classId);
          overridesByClassKey.set(
            classKey,
            buildScheduleOverridesFromDocs({
              classId: sched.classId,
              dateString,
              overrideDocs,
              exceptionDocs,
            })
          );
        }

        for (const teacher of teachersByUid.values()) {
          const planId = buildTeacherPlanDocId(teacher.uid, dateString);
          const existingPlan = existingPlansById.get(planId) || null;
          const teacherFilteredSchedules = filterSchedulesForTeacherAssignments({
            schedules: publishedSchedules,
            teacherUid: teacher.uid,
            teacherEmail: teacher.email,
            activeAssignments,
            revokedAssignments,
          });
          const nextPlan = computeTeacherDailyPlan({
            teacherUid: teacher.uid,
            teacherEmail: teacher.email,
            teacherAssignments: activeAssignments.filter((a) => a.teacherUid === teacher.uid),
            schedules: teacherFilteredSchedules,
            overridesByClassKey,
            sectionScopeByClassKey,
            calendarBundle,
            calendarVersion,
            dateString,
            nowMs,
            existingPlan,
            existingLogsByKey: dateString === karachi.dateString ? existingLogsByKey : undefined,
          });
          if (hasPlanContentChanged(existingPlan, nextPlan)) {
            pendingWrites.push({
              collection: 'notificationDailyPlans',
              docId: planId,
              data: nextPlan,
              kind: 'teacher_plan',
            });
          }
        }
      }

      // Suppress orphaned pending teacher plans (e.g., revoked or unassigned teachers)
      for (const existingPlan of existingPlansById.values()) {
        if (
          existingPlan.planType === 'teacher' &&
          existingPlan.status === 'pending' &&
          existingPlan.dateString >= karachi.dateString &&
          existingPlan.dateString <= horizonEndDate &&
          existingPlan.teacherUid &&
          !teachersByUid.has(existingPlan.teacherUid)
        ) {
          pendingWrites.push({
            collection: 'notificationDailyPlans',
            docId: existingPlan.id,
            data: {
              ...existingPlan,
              status: 'no_classes',
              nextActionAt: null,
              nextActionAtMs: null,
              hasClasses: false,
              updatedAt: nowIso,
            },
            kind: 'teacher_plan',
          });
        }
      }

      // 3. Apply pending writes in bounded concurrent batches (resumable if partial failure or budget hit)
      const maxWritesPerPass = Math.max(1, Math.floor(opts?.maxWritesPerPass ?? 400));
      const writeChunkSize = 20;
      let sectionPlansWritten = 0;
      let teacherPlansWritten = 0;
      let sectionIndexesWritten = 0;
      let writesExecuted = 0;
      let stoppedEarly = false;

      try {
        for (let i = 0; i < pendingWrites.length; i += writeChunkSize) {
          if (writesExecuted >= maxWritesPerPass) {
            stoppedEarly = true;
            break;
          }
          if (opts?.deadlineMs && Date.now() >= opts.deadlineMs) {
            stoppedEarly = true;
            break;
          }
          const remainingAllowance = maxWritesPerPass - writesExecuted;
          const chunk = pendingWrites.slice(i, i + Math.min(writeChunkSize, remainingAllowance));
          await Promise.all(
            chunk.map(async (w) => {
              await activeDb.setDoc(w.collection, w.docId, w.data, idToken);
              writesExecuted += 1;
              if (w.kind === 'section_plan') sectionPlansWritten += 1;
              else if (w.kind === 'teacher_plan') teacherPlansWritten += 1;
              else sectionIndexesWritten += 1;
            })
          );
          if (chunk.length < pendingWrites.length - i && writesExecuted >= maxWritesPerPass) {
            stoppedEarly = true;
            break;
          }
        }
      } catch (batchErr) {
        // Persist incomplete marker so the next tick resumes cleanly without duplicating written docs
        const partialMeta: NotificationPlanMetaDoc = {
          id: 'planMeta',
          builtForDate: karachi.dateString,
          complete: false,
          horizonDays: planHorizonDays,
          horizonEndDate,
          sectionPlanCount: publishedSchedules.length * horizonDates.length,
          teacherPlanCount: teachersByUid.size * horizonDates.length,
          sectionIndexCount: totalIndexCount,
          calendarVersion,
          updatedAt: new Date(getNow()).toISOString(),
        };
        await activeDb.setDoc('notificationSchedulerState', 'planMeta', partialMeta, idToken).catch(() => {});
        cachedPlanMeta = null;
        throw batchErr;
      }

      const complete = !stoppedEarly && writesExecuted >= pendingWrites.length;
      const planMeta: NotificationPlanMetaDoc = {
        studentMorningMinutes: SCHEDULE_MORNING_SUMMARY_MINUTES_PKT,
        id: 'planMeta',
        builtForDate: karachi.dateString,
        complete,
        horizonDays: planHorizonDays,
        horizonEndDate,
        sectionPlanCount: publishedSchedules.length * horizonDates.length,
        teacherPlanCount: teachersByUid.size * horizonDates.length,
        sectionIndexCount: totalIndexCount,
        calendarVersion,
        updatedAt: nowIso,
      };

      await activeDb.setDoc('notificationSchedulerState', 'planMeta', planMeta, idToken).catch(() => {});
      cachedPlanMeta = complete ? { fetchedAtMs: Date.now(), meta: planMeta } : null;
      if (metadataCacheTtlMs > 0) {
        const nowWall = Date.now();
        cachedConfigDocs = { fetchedAtMs: nowWall, docs: configDocs };
        cachedSectionDocs = { fetchedAtMs: nowWall, docs: sectionDocs };
        cachedCalendarBundle = { fetchedAtMs: nowWall, bundle: calendarBundle };
      }

      return {
        builtForDate: karachi.dateString,
        horizonDays: planHorizonDays,
        sectionPlansWritten,
        teacherPlansWritten,
        sectionIndexesWritten,
        complete,
        resumedFromPartial,
        skippedLocked: false,
      };
    } finally {
      if (leaseAcquired && typeof activeDb.runTransaction === 'function') {
        await activeDb
          .runTransaction(idToken, async (tx) => {
            const cur = await tx.getDoc('notificationSchedulerState', 'planBuildLease');
            if (cur && cleanStr(cur.ownerId) === leaseOwnerId) {
              await tx.setDoc('notificationSchedulerState', 'planBuildLease', {
                ...cur,
                status: 'idle',
                leaseExpiresAtMs: 0,
                releasedAt: new Date(getNow()).toISOString(),
              });
            }
          })
          .catch(() => {});
      }
    }
  }

  /**
   * Regenerates future daily plans ONLY for one affected section (plus teachers teaching it)
   * when a CR publishes/updates a timetable. Preserves all completed morning/pre30 statuses.
   */
  async function notifyTeacherChange(uid: string, label: string, plan: NotificationDailyPlan, token: string) {
    const eventId = ['teacher_change', safeIdSegment(uid), cleanScheduleClassKey(label), plan.dateString,
      plan.timetableVersion, getNow()].join('_');
    await fanOutNotificationsAndPush({
      db, idToken: token, docIdPrefix: eventId, eventId,
      recipients: [{ uid, role: 'teacher' }], category: 'scheduleReminders',
      eventType: 'teacher_schedule_updated', title: 'Teaching schedule updated',
      body: label + ' · ' + plan.dateString + ' · Review your updated timetable.',
      url: '/teacher/today-classes', actionTab: 'today-classes', nowMs: getNow(),
      sendNotificationFn: options.sendNotificationFn,
    }).catch(() => console.warn('Teacher schedule change delivery failed'));
  }

  async function regeneratePlansForSection(params: {
    notifyChanges?: boolean;
    schedule: RecurringSchedule;
    idToken: string;
    activeDb?: PushDbAdapter;
  }): Promise<{ plansUpdated: number }> {
    const targetDb = params.activeDb || db;
    const nowMs = getNow();
    const wallNowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const karachi = getKarachiDateTime(new Date(nowMs));
    const horizonDates = enumerateHorizonDates(karachi.dateString, planHorizonDays);
    const classKey = cleanScheduleClassKey(params.schedule.classId);
    cachedConfigDocs = null;

    const [
      sectionDocs,
      calendarBundle,
      overrideDocs,
      exceptionDocs,
      todayLogDocs,
      schedDocs,
      configDocs,
      teacherAssignmentDocs,
      legacyTeacherAssignmentDocs,
    ] = await Promise.all([
      cachedSectionDocs && metadataCacheTtlMs > 0 && wallNowMs - cachedSectionDocs.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedSectionDocs.docs)
        : listAllDocsPaginated(targetDb, 'sections', params.idToken),
      cachedCalendarBundle &&
      metadataCacheTtlMs > 0 &&
      wallNowMs - cachedCalendarBundle.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedCalendarBundle.bundle)
        : loadAcademicCalendarBundle(targetDb, params.idToken),
      listAllDocsPaginated(targetDb, 'scheduleOverrides', params.idToken),
      typeof targetDb.queryDocs === 'function'
        ? targetDb
            .queryDocs('classScheduleExceptions', [{ field: 'occurrenceDate', op: 'GREATER_THAN_OR_EQUAL', value: karachi.dateString }], params.idToken, 200)
            .catch(() => [])
        : listAllDocsPaginated(targetDb, 'classScheduleExceptions', params.idToken),
      typeof targetDb.queryDocs === 'function'
        ? targetDb
            .queryDocs('notificationSchedulerLog', [{ field: 'dateString', op: 'EQUAL', value: karachi.dateString }], params.idToken, 200)
            .catch(() => [])
        : Promise.resolve([]),
      listAllDocsPaginated(targetDb, 'schedules', params.idToken),
      listAllDocsPaginated(targetDb, 'scheduleNotificationConfigs', params.idToken),
      listAllDocsPaginated(targetDb, 'subjectTeacherAssignments', params.idToken),
      listAllDocsPaginated(targetDb, 'teacherAssignments', params.idToken),
    ]);

    const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);
    const sectionScope = sectionScopeByClassKey.get(classKey) || null;
    const calendarVersion = computeCalendarVersion(calendarBundle);
    const existingLogsByKey = new Map<string, Record<string, any>>();
    for (const d of todayLogDocs) existingLogsByKey.set(d.id, d.data || {});

    const previousSchedules = await resolveAllPublishedSchedulesFromDocs(schedDocs, configDocs);
    const effectiveSchedules = previousSchedules.filter(
      (s) => cleanScheduleClassKey(s.classId) !== classKey
    );
    if (params.schedule.status !== 'draft') {
      effectiveSchedules.push(params.schedule);
    }

    const activeAssignments = normalizeActiveTeacherAssignmentDocs([
      ...teacherAssignmentDocs,
      ...legacyTeacherAssignmentDocs,
    ]);

    // Collect every teacher UID potentially affected by this section's old or new timetable
    const candidateTeacherEmails = new Set<string>();
    const candidateTeacherUids = new Set<string>();
    const previousMatching = previousSchedules.find(
      (s) => cleanScheduleClassKey(s.classId) === classKey
    );
    for (const item of [...(params.schedule.items || []), ...(previousMatching?.items || [])]) {
      const uid = cleanStr(item.teacherUid);
      const email = cleanStr(item.teacherEmail).toLowerCase();
      if (uid) candidateTeacherUids.add(uid);
      if (email) candidateTeacherEmails.add(email);
    }
    for (const a of activeAssignments) {
      if (!a.teacherUid) continue;
      const secMatch =
        (sectionScope?.sectionId && a.sectionId && a.sectionId === sectionScope.sectionId) ||
        doClassSectionLabelsMatch(params.schedule.classId, a);
      if (secMatch) {
        candidateTeacherUids.add(a.teacherUid);
        if (a.teacherEmail) candidateTeacherEmails.add(cleanStr(a.teacherEmail).toLowerCase());
      }
    }

    // Resolve teacher UIDs referenced only by email via targeted query (never scanning all users)
    const teacherEmailByUid = new Map<string, string>();
    for (const a of activeAssignments) {
      if (a.teacherUid && a.teacherEmail) {
        teacherEmailByUid.set(a.teacherUid, cleanStr(a.teacherEmail).toLowerCase());
      }
    }
    for (const email of candidateTeacherEmails) {
      if (typeof targetDb.queryDocs === 'function') {
        const matchedUsers = await targetDb
          .queryDocs('users', [{ field: 'email', op: 'EQUAL', value: email }], params.idToken, 5)
          .catch(() => []);
        for (const u of matchedUsers) {
          const uid = cleanStr(u.data?.uid || u.id);
          if (uid && isAccountEligible(u.data) && cleanStr(u.data?.teacherStatus).toLowerCase() !== 'revoked') {
            candidateTeacherUids.add(uid);
            teacherEmailByUid.set(uid, email);
          }
        }
      }
    }

    // Verify eligibility for direct UID candidates via targeted getDoc
    const eligibleTeacherUids: string[] = [];
    for (const uid of candidateTeacherUids) {
      const uDoc = await targetDb.getDoc('users', uid, params.idToken).catch(() => null);
      if (uDoc && (!isAccountEligible(uDoc) || cleanStr(uDoc.teacherStatus).toLowerCase() === 'revoked')) {
        continue;
      }
      if (uDoc?.email && !teacherEmailByUid.has(uid)) {
        teacherEmailByUid.set(uid, cleanStr(uDoc.email).toLowerCase());
      }
      eligibleTeacherUids.push(uid);
    }

    let plansUpdated = 0;

    const changedTeachers = new Map<string, NotificationDailyPlan>();
    if (params.schedule.status === 'draft') {
      for (const dateString of horizonDates) {
        const planId = buildSectionPlanDocId(classKey, dateString);
        const existingRaw = await targetDb
          .getDoc('notificationDailyPlans', planId, params.idToken)
          .catch(() => null);
        const existingPlan = normalizePlanFromFirestore(planId, existingRaw);
        if (existingPlan && existingPlan.status === 'pending') {
          await targetDb.setDoc(
            'notificationDailyPlans',
            planId,
            {
              ...existingPlan,
              status: 'no_classes',
              nextActionAt: null,
              nextActionAtMs: null,
              hasClasses: false,
              updatedAt: nowIso,
            },
            params.idToken
          );
          plansUpdated += 1;
        }
      }
    } else {
      for (const dateString of horizonDates) {
        const planId = buildSectionPlanDocId(classKey, dateString);
        const existingRaw = await targetDb
          .getDoc('notificationDailyPlans', planId, params.idToken)
          .catch(() => null);
        const existingPlan = normalizePlanFromFirestore(planId, existingRaw);
        const overrides = buildScheduleOverridesFromDocs({
          classId: params.schedule.classId,
          dateString,
          overrideDocs,
          exceptionDocs,
        });
        const nextPlan = computeSectionDailyPlan({
          schedule: params.schedule,
          dateString,
          overrides,
          sectionScope,
          calendarBundle,
          calendarVersion,
          nowMs,
          existingPlan,
          existingLogsByKey: dateString === karachi.dateString ? existingLogsByKey : undefined,
        });
        if (hasPlanContentChanged(existingPlan, nextPlan)) {
          await targetDb.setDoc('notificationDailyPlans', planId, nextPlan, params.idToken);
          plansUpdated += 1;
        }
      }
    }

    // Recompute affected teachers' daily plans across horizon while preserving completed states
    if (eligibleTeacherUids.length > 0) {
      for (const dateString of horizonDates) {
        const overridesByClassKey = new Map<string, ScheduleOverrideItem[]>();
        for (const sched of effectiveSchedules) {
          overridesByClassKey.set(
            cleanScheduleClassKey(sched.classId),
            buildScheduleOverridesFromDocs({
              classId: sched.classId,
              dateString,
              overrideDocs,
              exceptionDocs,
            })
          );
        }

        for (const teacherUid of eligibleTeacherUids) {
          const planId = buildTeacherPlanDocId(teacherUid, dateString);
          const existingRaw = await targetDb
            .getDoc('notificationDailyPlans', planId, params.idToken)
            .catch(() => null);
          const existingPlan = normalizePlanFromFirestore(planId, existingRaw);
          const nextPlan = computeTeacherDailyPlan({
            teacherUid,
            teacherEmail: teacherEmailByUid.get(teacherUid),
            teacherAssignments: activeAssignments.filter((a) => a.teacherUid === teacherUid),
            schedules: effectiveSchedules,
            overridesByClassKey,
            sectionScopeByClassKey,
            calendarBundle,
            calendarVersion,
            dateString,
            nowMs,
            existingPlan,
            existingLogsByKey: dateString === karachi.dateString ? existingLogsByKey : undefined,
          });
          if (hasPlanContentChanged(existingPlan, nextPlan)) {
            await targetDb.setDoc('notificationDailyPlans', planId, nextPlan, params.idToken);
            plansUpdated += 1;
            if (params.notifyChanges && existingPlan && existingPlan.timetableVersion !== nextPlan.timetableVersion &&
                (existingPlan.hasClasses || nextPlan.hasClasses) && !changedTeachers.has(teacherUid) &&
                activeAssignments.some(a => a.teacherUid === teacherUid && doClassSectionLabelsMatch(params.schedule.classId, a))) {
              changedTeachers.set(teacherUid, nextPlan);
            }
          }
        }
      }
    }
    for (const [uid, plan] of changedTeachers) {
      await notifyTeacherChange(uid, params.schedule.classId, plan, params.idToken);
    }
    return { plansUpdated };
  }

  /**
   * Regenerates ONLY the plans overlapping the dates & scope affected by an Admin Academic Calendar edit.
   * Invalidates cached calendar metadata immediately and preserves completed notification states.
   */
  async function regeneratePlansForCalendarChange(event: {
    scope: string;
    startDate?: string | null;
    endDate?: string | null;
    classId?: string | null;
    sectionId?: string | null;
    idToken: string;
  }): Promise<{ affectedDates: string[]; plansUpdated: number }> {
    cachedCalendarBundle = null;
    const nowMs = getNow();
    const karachi = getKarachiDateTime(new Date(nowMs));
    const affectedDates = filterHorizonDatesAffectedByCalendarChange({
      todayDateString: karachi.dateString,
      horizonDays: planHorizonDays,
      startDate: event.startDate,
      endDate: event.endDate,
    });
    if (affectedDates.length === 0) {
      return { affectedDates: [], plansUpdated: 0 };
    }

    const [
      schedDocs,
      configDocs,
      sectionDocs,
      calendarBundle,
      overrideDocs,
      exceptionDocs,
      teacherAssignmentDocs,
      legacyTeacherAssignmentDocs,
      todayLogDocs,
    ] = await Promise.all([
      listAllDocsPaginated(db, 'schedules', event.idToken),
      listAllDocsPaginated(db, 'scheduleNotificationConfigs', event.idToken),
      listAllDocsPaginated(db, 'sections', event.idToken),
      loadAcademicCalendarBundle(db, event.idToken),
      listAllDocsPaginated(db, 'scheduleOverrides', event.idToken),
      listAllDocsPaginated(db, 'classScheduleExceptions', event.idToken),
      listAllDocsPaginated(db, 'subjectTeacherAssignments', event.idToken),
      listAllDocsPaginated(db, 'teacherAssignments', event.idToken),
      affectedDates.includes(karachi.dateString) && typeof db.queryDocs === 'function'
        ? db
            .queryDocs(
              'notificationSchedulerLog',
              [{ field: 'dateString', op: 'EQUAL', value: karachi.dateString }],
              event.idToken,
              500
            )
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const publishedSchedules = await resolveAllPublishedSchedulesFromDocs(schedDocs, configDocs);
    const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);
    const calendarVersion = computeCalendarVersion(calendarBundle);
    const existingLogsByKey = new Map<string, Record<string, any>>();
    for (const d of todayLogDocs) existingLogsByKey.set(d.id, d.data || {});

    const scopeLower = cleanStr(event.scope || 'institution').toLowerCase();
    const filterClassId = cleanStr(event.classId).toLowerCase();
    const filterSectionId = cleanStr(event.sectionId).toLowerCase();

    const affectedSchedules = publishedSchedules.filter((sched) => {
      if (scopeLower === 'institution') return true;
      const scopeInfo = sectionScopeByClassKey.get(cleanScheduleClassKey(sched.classId));
      if (scopeLower === 'section' && filterSectionId) {
        return cleanStr(scopeInfo?.sectionId).toLowerCase() === filterSectionId;
      }
      if (scopeLower === 'class' && filterClassId) {
        return cleanStr(scopeInfo?.classId).toLowerCase() === filterClassId;
      }
      return true;
    });

    let plansUpdated = 0;
    for (const sched of affectedSchedules) {
      const classKey = cleanScheduleClassKey(sched.classId);
      const sectionScope = sectionScopeByClassKey.get(classKey) || null;
      for (const dateString of affectedDates) {
        const planId = buildSectionPlanDocId(classKey, dateString);
        const existingRaw = await db
          .getDoc('notificationDailyPlans', planId, event.idToken)
          .catch(() => null);
        const existingPlan = normalizePlanFromFirestore(planId, existingRaw);
        const overrides = buildScheduleOverridesFromDocs({
          classId: sched.classId,
          dateString,
          overrideDocs,
          exceptionDocs,
        });
        const nextPlan = computeSectionDailyPlan({
          schedule: sched,
          dateString,
          overrides,
          sectionScope,
          calendarBundle,
          calendarVersion,
          nowMs,
          existingPlan,
          existingLogsByKey: dateString === karachi.dateString ? existingLogsByKey : undefined,
        });
        if (hasPlanContentChanged(existingPlan, nextPlan)) {
          await db.setDoc('notificationDailyPlans', planId, nextPlan, event.idToken);
          plansUpdated += 1;
        }
      }
    }

    // Update affected teacher plans on those affected dates
    const activeAssignments = normalizeActiveTeacherAssignmentDocs([
      ...teacherAssignmentDocs,
      ...legacyTeacherAssignmentDocs,
    ]);
    const affectedTeacherUids = new Set<string>();
    for (const a of activeAssignments) {
      if (a.teacherUid) affectedTeacherUids.add(a.teacherUid);
    }
    for (const sched of affectedSchedules) {
      for (const item of sched.items || []) {
        if (cleanStr(item.teacherUid)) affectedTeacherUids.add(cleanStr(item.teacherUid));
      }
    }

    for (const dateString of affectedDates) {
      const overridesByClassKey = new Map<string, ScheduleOverrideItem[]>();
      for (const sched of publishedSchedules) {
        overridesByClassKey.set(
          cleanScheduleClassKey(sched.classId),
          buildScheduleOverridesFromDocs({
            classId: sched.classId,
            dateString,
            overrideDocs,
            exceptionDocs,
          })
        );
      }
      for (const teacherUid of affectedTeacherUids) {
        const planId = buildTeacherPlanDocId(teacherUid, dateString);
        const existingRaw = await db
          .getDoc('notificationDailyPlans', planId, event.idToken)
          .catch(() => null);
        if (!existingRaw) continue;
        const existingPlan = normalizePlanFromFirestore(planId, existingRaw);
        const nextPlan = computeTeacherDailyPlan({
          teacherUid,
          teacherAssignments: activeAssignments.filter((a) => a.teacherUid === teacherUid),
          schedules: publishedSchedules,
          overridesByClassKey,
          sectionScopeByClassKey,
          calendarBundle,
          calendarVersion,
          dateString,
          nowMs,
          existingPlan,
          existingLogsByKey: dateString === karachi.dateString ? existingLogsByKey : undefined,
        });
        if (hasPlanContentChanged(existingPlan, nextPlan)) {
          await db.setDoc('notificationDailyPlans', planId, nextPlan, event.idToken);
          plansUpdated += 1;
        }
      }
    }

    return { affectedDates, plansUpdated };
  }

  /**
   * Recomputes ONLY the section plan + affected teacher plans for a single occurrence date
   * when a class is cancelled or restored via `/api/class-cancellations/{cancel,restore}`.
   * Preserves completed notification states and skips dates outside the planning horizon.
   */
  async function regeneratePlansForScheduleException(event: {
    classId?: string | null;
    sectionId?: string | null;
    occurrenceDate: string;
    notifyChanges?: boolean;
    teacherUid?: string | null;
    idToken?: string;
    activeDb?: PushDbAdapter;
  }): Promise<{ plansUpdated: number; skippedOutsideHorizon?: boolean }> {
    const targetDb = event.activeDb || db;
    const idToken = event.idToken || '';
    const nowMs = getNow();
    const wallNowMs = Date.now();
    const karachi = getKarachiDateTime(new Date(nowMs));
    const horizonDates = enumerateHorizonDates(karachi.dateString, planHorizonDays);
    const occurrenceDate = cleanStr(event.occurrenceDate);
    if (!occurrenceDate || !horizonDates.includes(occurrenceDate)) {
      return { plansUpdated: 0, skippedOutsideHorizon: true };
    }

    const [
      schedDocs,
      configDocs,
      sectionDocs,
      calendarBundle,
      overrideDocs,
      exceptionDocs,
      teacherAssignmentDocs,
      legacyTeacherAssignmentDocs,
      todayLogDocs,
    ] = await Promise.all([
      listAllDocsPaginated(targetDb, 'schedules', idToken),
      cachedConfigDocs && metadataCacheTtlMs > 0 && wallNowMs - cachedConfigDocs.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedConfigDocs.docs)
        : listAllDocsPaginated(targetDb, 'scheduleNotificationConfigs', idToken),
      cachedSectionDocs && metadataCacheTtlMs > 0 && wallNowMs - cachedSectionDocs.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedSectionDocs.docs)
        : listAllDocsPaginated(targetDb, 'sections', idToken),
      cachedCalendarBundle &&
      metadataCacheTtlMs > 0 &&
      wallNowMs - cachedCalendarBundle.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedCalendarBundle.bundle)
        : loadAcademicCalendarBundle(targetDb, idToken),
      typeof targetDb.queryDocs === 'function'
        ? targetDb
            .queryDocs('scheduleOverrides', [{ field: 'date', op: 'EQUAL', value: occurrenceDate }], idToken, 200)
            .catch(() => [])
        : listAllDocsPaginated(targetDb, 'scheduleOverrides', idToken),
      typeof targetDb.queryDocs === 'function'
        ? targetDb
            .queryDocs(
              'classScheduleExceptions',
              [{ field: 'occurrenceDate', op: 'EQUAL', value: occurrenceDate }],
              idToken,
              200
            )
            .catch(() => [])
        : listAllDocsPaginated(targetDb, 'classScheduleExceptions', idToken),
      listAllDocsPaginated(targetDb, 'subjectTeacherAssignments', idToken),
      listAllDocsPaginated(targetDb, 'teacherAssignments', idToken),
      occurrenceDate === karachi.dateString && typeof targetDb.queryDocs === 'function'
        ? targetDb
            .queryDocs(
              'notificationSchedulerLog',
              [{ field: 'dateString', op: 'EQUAL', value: occurrenceDate }],
              idToken,
              200
            )
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const publishedSchedules = await resolveAllPublishedSchedulesFromDocs(schedDocs, configDocs);
    const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);
    const calendarVersion = computeCalendarVersion(calendarBundle);
    const existingLogsByKey = new Map<string, Record<string, any>>();
    for (const d of todayLogDocs) existingLogsByKey.set(d.id, d.data || {});

    const requestedClassKey = event.classId ? cleanScheduleClassKey(event.classId) : '';
    const requestedSectionId = cleanStr(event.sectionId).toLowerCase();
    const matchedSchedule = publishedSchedules.find((s) => {
      const sKey = cleanScheduleClassKey(s.classId);
      if (requestedClassKey && sKey === requestedClassKey) return true;
      const scope = sectionScopeByClassKey.get(sKey);
      if (requestedSectionId && cleanStr(scope?.sectionId).toLowerCase() === requestedSectionId) return true;
      return false;
    });

    let plansUpdated = 0;
    const affectedTeacherUids = new Set<string>();
    if (cleanStr(event.teacherUid)) {
      affectedTeacherUids.add(cleanStr(event.teacherUid));
    }

    if (matchedSchedule) {
      const classKey = cleanScheduleClassKey(matchedSchedule.classId);
      const sectionScope = sectionScopeByClassKey.get(classKey) || null;
      const planId = buildSectionPlanDocId(classKey, occurrenceDate);
      const existingRaw = await targetDb
        .getDoc('notificationDailyPlans', planId, idToken)
        .catch(() => null);
      const existingPlan = normalizePlanFromFirestore(planId, existingRaw);
      const overrides = buildScheduleOverridesFromDocs({
        classId: matchedSchedule.classId,
        dateString: occurrenceDate,
        overrideDocs,
        exceptionDocs,
      });
      const nextPlan = computeSectionDailyPlan({
        schedule: matchedSchedule,
        dateString: occurrenceDate,
        overrides,
        sectionScope,
        calendarBundle,
        calendarVersion,
        nowMs,
        existingPlan,
        existingLogsByKey: occurrenceDate === karachi.dateString ? existingLogsByKey : undefined,
      });
      if (hasPlanContentChanged(existingPlan, nextPlan)) {
        await targetDb.setDoc('notificationDailyPlans', planId, nextPlan, idToken);
        plansUpdated += 1;
      }

      for (const item of matchedSchedule.items || []) {
        if (cleanStr(item.teacherUid)) {
          affectedTeacherUids.add(cleanStr(item.teacherUid));
        }
      }
    }

    const activeAssignments = normalizeActiveTeacherAssignmentDocs([
      ...teacherAssignmentDocs,
      ...legacyTeacherAssignmentDocs,
    ]);
    for (const a of activeAssignments) {
      if (!a.teacherUid) continue;
      const matchesSection =
        (requestedSectionId && cleanStr(a.sectionId).toLowerCase() === requestedSectionId) ||
        (matchedSchedule && doClassSectionLabelsMatch(matchedSchedule.classId, a));
      if (matchesSection) {
        affectedTeacherUids.add(a.teacherUid);
      }
    }

    if (affectedTeacherUids.size > 0) {
      const overridesByClassKey = new Map<string, ScheduleOverrideItem[]>();
      for (const sched of publishedSchedules) {
        overridesByClassKey.set(
          cleanScheduleClassKey(sched.classId),
          buildScheduleOverridesFromDocs({
            classId: sched.classId,
            dateString: occurrenceDate,
            overrideDocs,
            exceptionDocs,
          })
        );
      }
      for (const tUid of affectedTeacherUids) {
        const uDoc = await targetDb.getDoc('users', tUid, idToken).catch(() => null);
        if (uDoc && (!isAccountEligible(uDoc) || cleanStr(uDoc.teacherStatus).toLowerCase() === 'revoked')) {
          continue;
        }
        const planId = buildTeacherPlanDocId(tUid, occurrenceDate);
        const existingRaw = await targetDb
          .getDoc('notificationDailyPlans', planId, idToken)
          .catch(() => null);
        const existingPlan = normalizePlanFromFirestore(planId, existingRaw);
        const nextPlan = computeTeacherDailyPlan({
          teacherUid: tUid,
          teacherEmail: cleanStr(uDoc?.email).toLowerCase() || undefined,
          teacherAssignments: activeAssignments.filter((a) => a.teacherUid === tUid),
          schedules: publishedSchedules,
          overridesByClassKey,
          sectionScopeByClassKey,
          calendarBundle,
          calendarVersion,
          dateString: occurrenceDate,
          nowMs,
          existingPlan,
          existingLogsByKey: occurrenceDate === karachi.dateString ? existingLogsByKey : undefined,
        });
        if (hasPlanContentChanged(existingPlan, nextPlan)) {
          await targetDb.setDoc('notificationDailyPlans', planId, nextPlan, idToken);
          plansUpdated += 1;
          if (event.notifyChanges && matchedSchedule && existingPlan && existingPlan.timetableVersion !== nextPlan.timetableVersion &&
              activeAssignments.some(a => a.teacherUid === tUid && doClassSectionLabelsMatch(matchedSchedule.classId, a))) {
            await notifyTeacherChange(tUid, matchedSchedule.classId, nextPlan, idToken);
          }
        }
      }
    }

    return { plansUpdated };
  }

  /**
   * Recomputes ONLY the affected teacher's horizon plans (without scanning all users or touching
   * other teachers/sections) when a teacher invitation is redeemed or an assignment is revoked/reactivated.
   */
  async function regeneratePlansForTeacherChange(event: {
    teacherUid?: string | null;
    teacherEmail?: string | null;
    idToken?: string;
    activeDb?: PushDbAdapter;
  }): Promise<{ plansUpdated: number }> {
    const targetDb = event.activeDb || db;
    const idToken = event.idToken || '';
    const nowMs = getNow();
    const wallNowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const karachi = getKarachiDateTime(new Date(nowMs));
    const horizonDates = enumerateHorizonDates(karachi.dateString, planHorizonDays);

    let resolvedUid = cleanStr(event.teacherUid);
    let resolvedEmail = cleanStr(event.teacherEmail).toLowerCase();
    let userDoc: Record<string, any> | null = resolvedUid
      ? await targetDb.getDoc('users', resolvedUid, idToken).catch(() => null)
      : null;

    if (!userDoc && resolvedEmail && typeof targetDb.queryDocs === 'function') {
      const matched = await targetDb
        .queryDocs('users', [{ field: 'email', op: 'EQUAL', value: resolvedEmail }], idToken, 5)
        .catch(() => []);
      if (matched.length > 0 && matched[0]?.data) {
        userDoc = matched[0].data;
        resolvedUid = resolvedUid || cleanStr(userDoc.uid || matched[0].id);
      }
    }

    if (!resolvedUid) {
      return { plansUpdated: 0 };
    }
    if (!resolvedEmail && userDoc?.email) {
      resolvedEmail = cleanStr(userDoc.email).toLowerCase();
    }

    const teacherIsRevokedOrIneligible = Boolean(
      userDoc && (!isAccountEligible(userDoc) || cleanStr(userDoc.teacherStatus).toLowerCase() === 'revoked')
    );

    const [
      schedDocs,
      configDocs,
      sectionDocs,
      calendarBundle,
      overrideDocs,
      exceptionDocs,
      teacherAssignmentDocs,
      legacyTeacherAssignmentDocs,
      todayLogDocs,
    ] = await Promise.all([
      listAllDocsPaginated(targetDb, 'schedules', idToken),
      cachedConfigDocs && metadataCacheTtlMs > 0 && wallNowMs - cachedConfigDocs.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedConfigDocs.docs)
        : listAllDocsPaginated(targetDb, 'scheduleNotificationConfigs', idToken),
      cachedSectionDocs && metadataCacheTtlMs > 0 && wallNowMs - cachedSectionDocs.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedSectionDocs.docs)
        : listAllDocsPaginated(targetDb, 'sections', idToken),
      cachedCalendarBundle &&
      metadataCacheTtlMs > 0 &&
      wallNowMs - cachedCalendarBundle.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedCalendarBundle.bundle)
        : loadAcademicCalendarBundle(targetDb, idToken),
      listAllDocsPaginated(targetDb, 'scheduleOverrides', idToken),
      typeof targetDb.queryDocs === 'function'
        ? targetDb
            .queryDocs(
              'classScheduleExceptions',
              [{ field: 'occurrenceDate', op: 'GREATER_THAN_OR_EQUAL', value: karachi.dateString }],
              idToken,
              500
            )
            .catch(() => [])
        : listAllDocsPaginated(targetDb, 'classScheduleExceptions', idToken),
      listAllDocsPaginated(targetDb, 'subjectTeacherAssignments', idToken),
      listAllDocsPaginated(targetDb, 'teacherAssignments', idToken),
      typeof targetDb.queryDocs === 'function'
        ? targetDb
            .queryDocs(
              'notificationSchedulerLog',
              [{ field: 'dateString', op: 'EQUAL', value: karachi.dateString }],
              idToken,
              200
            )
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const publishedSchedules = await resolveAllPublishedSchedulesFromDocs(schedDocs, configDocs);
    const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);
    const calendarVersion = computeCalendarVersion(calendarBundle);
    const existingLogsByKey = new Map<string, Record<string, any>>();
    for (const d of todayLogDocs) existingLogsByKey.set(d.id, d.data || {});

    const allRawAssignments = [
      ...teacherAssignmentDocs,
      ...legacyTeacherAssignmentDocs,
    ];
    const activeAssignments = normalizeActiveTeacherAssignmentDocs(allRawAssignments).filter(
      (a) => a.teacherUid === resolvedUid
    );
    const revokedAssignments = normalizeRevokedTeacherAssignmentDocs(allRawAssignments);

    let plansUpdated = 0;

    for (const dateString of horizonDates) {
      const planId = buildTeacherPlanDocId(resolvedUid, dateString);
      const existingRaw = await targetDb
        .getDoc('notificationDailyPlans', planId, idToken)
        .catch(() => null);
      const existingPlan = normalizePlanFromFirestore(planId, existingRaw);

      if (teacherIsRevokedOrIneligible) {
        if (existingPlan && existingPlan.status === 'pending') {
          await targetDb.setDoc(
            'notificationDailyPlans',
            planId,
            {
              ...existingPlan,
              status: 'no_classes',
              nextActionAt: null,
              nextActionAtMs: null,
              hasClasses: false,
              updatedAt: nowIso,
            },
            idToken
          );
          plansUpdated += 1;
        }
        continue;
      }

      const teacherSchedules = filterSchedulesForTeacherAssignments({
        schedules: publishedSchedules,
        teacherUid: resolvedUid,
        teacherEmail: resolvedEmail || undefined,
        activeAssignments,
        revokedAssignments,
      });

      const overridesByClassKey = new Map<string, ScheduleOverrideItem[]>();
      for (const sched of teacherSchedules) {
        overridesByClassKey.set(
          cleanScheduleClassKey(sched.classId),
          buildScheduleOverridesFromDocs({
            classId: sched.classId,
            dateString,
            overrideDocs,
            exceptionDocs,
          })
        );
      }

      const nextPlan = computeTeacherDailyPlan({
        teacherUid: resolvedUid,
        teacherEmail: resolvedEmail || undefined,
        teacherAssignments: activeAssignments,
        schedules: teacherSchedules,
        overridesByClassKey,
        sectionScopeByClassKey,
        calendarBundle,
        calendarVersion,
        dateString,
        nowMs,
        existingPlan,
        existingLogsByKey: dateString === karachi.dateString ? existingLogsByKey : undefined,
      });

      if (hasPlanContentChanged(existingPlan, nextPlan)) {
        await targetDb.setDoc('notificationDailyPlans', planId, nextPlan, idToken);
        plansUpdated += 1;
      }
    }

    return { plansUpdated };
  }

  /**
   * Cleans up future pending plans and section indexes when Master Admin permanently
   * deletes/archives a subject, section, or academic class.
   */
  async function purgePlansForDeletedScope(event: {
    type: 'subject' | 'section' | 'academic_class' | 'class';
    classId?: string | null;
    sectionId?: string | null;
    assignedClass?: string | null;
    affectedTeacherUids?: string[];
    idToken?: string;
    activeDb?: PushDbAdapter;
  }): Promise<{ plansSuppressed: number; indexesDeleted: number; teacherPlansUpdated: number }> {
    const targetDb = event.activeDb || db;
    const idToken = event.idToken || '';
    const nowMs = getNow();
    const nowIso = new Date(nowMs).toISOString();
    const karachi = getKarachiDateTime(new Date(nowMs));
    const horizonDates = enumerateHorizonDates(karachi.dateString, planHorizonDays);

    invalidateMetadataCache();

    let plansSuppressed = 0;
    let indexesDeleted = 0;
    let teacherPlansUpdated = 0;

    if (event.type === 'section' || event.type === 'class' || event.type === 'academic_class') {
      const classKey = event.assignedClass ? cleanScheduleClassKey(event.assignedClass) : '';
      const targetSectionId = cleanStr(event.sectionId);
      const targetClassId = cleanStr(event.classId);

      // Delete matching sectionNotificationIndexes doc(s)
      if (typeof targetDb.deleteDoc === 'function') {
        if (classKey) {
          await targetDb.deleteDoc('sectionNotificationIndexes', classKey, idToken).catch(() => {});
          indexesDeleted += 1;
        }
        if (targetSectionId && typeof targetDb.queryDocs === 'function') {
          const matchedIdx = await targetDb
            .queryDocs(
              'sectionNotificationIndexes',
              [{ field: 'sectionId', op: 'EQUAL', value: targetSectionId }],
              idToken,
              20
            )
            .catch(() => []);
          for (const idxDoc of matchedIdx) {
            if (idxDoc.id !== classKey) {
              await targetDb.deleteDoc('sectionNotificationIndexes', idxDoc.id, idToken).catch(() => {});
              indexesDeleted += 1;
            }
          }
        }
      }

      // Suppress future pending section plans for deleted scope
      for (const dateString of horizonDates) {
        if (classKey) {
          const planId = buildSectionPlanDocId(classKey, dateString);
          const raw = await targetDb.getDoc('notificationDailyPlans', planId, idToken).catch(() => null);
          const plan = normalizePlanFromFirestore(planId, raw);
          if (plan && plan.status === 'pending') {
            await targetDb.setDoc(
              'notificationDailyPlans',
              planId,
              {
                ...plan,
                status: 'no_classes',
                nextActionAt: null,
                nextActionAtMs: null,
                hasClasses: false,
                updatedAt: nowIso,
              },
              idToken
            );
            plansSuppressed += 1;
          }
        }
      }

      if ((targetSectionId || targetClassId) && typeof targetDb.queryDocs === 'function') {
        const filterField = targetSectionId ? 'sectionId' : 'academicClassId';
        const filterVal = targetSectionId || targetClassId;
        const scopedPlans = await targetDb
          .queryDocs(
            'notificationDailyPlans',
            [{ field: filterField, op: 'EQUAL', value: filterVal }],
            idToken,
            200
          )
          .catch(() => []);
        for (const p of scopedPlans) {
          const normalized = normalizePlanFromFirestore(p.id, p.data);
          if (normalized && normalized.status === 'pending' && normalized.dateString >= karachi.dateString) {
            await targetDb.setDoc(
              'notificationDailyPlans',
              p.id,
              {
                ...normalized,
                status: 'no_classes',
                nextActionAt: null,
                nextActionAtMs: null,
                hasClasses: false,
                updatedAt: nowIso,
              },
              idToken
            );
            plansSuppressed += 1;
          }
        }
      }
    } else if (event.type === 'subject' && event.assignedClass) {
      const classKey = cleanScheduleClassKey(event.assignedClass);
      const schedDoc = await targetDb
        .getDoc('schedules', `schedule_${classKey}`, idToken)
        .catch(() => null);
      if (schedDoc && Array.isArray(schedDoc.items)) {
        const res = await regeneratePlansForSection({
          schedule: {
            id: cleanStr(schedDoc.id) || `schedule_${classKey}`,
            classId: cleanStr(schedDoc.classId) || event.assignedClass,
            status: cleanStr(schedDoc.status).toLowerCase() === 'draft' ? 'draft' : 'published',
            semester: schedDoc.semester,
            startDate: schedDoc.startDate,
            endDate: schedDoc.endDate,
            items: schedDoc.items,
          },
          idToken,
          activeDb: targetDb,
        });
        plansSuppressed += res.plansUpdated;
      }
    }

    for (const tUid of event.affectedTeacherUids || []) {
      const cleanUid = cleanStr(tUid);
      if (!cleanUid) continue;
      const res = await regeneratePlansForTeacherChange({
        teacherUid: cleanUid,
        idToken,
        activeDb: targetDb,
      });
      teacherPlansUpdated += res.plansUpdated;
    }

    return { plansSuppressed, indexesDeleted, teacherPlansUpdated };
  }

  async function syncSectionRecipientIndex(
    sectionLabel: string,
    idToken = ''
  ): Promise<SectionNotificationIndexDoc> {
    const nowMs = getNow();
    const sectionDocs =
      cachedSectionDocs &&
      metadataCacheTtlMs > 0 &&
      Date.now() - cachedSectionDocs.fetchedAtMs < metadataCacheTtlMs
        ? cachedSectionDocs.docs
        : await listAllDocsPaginated(db, 'sections', idToken);
    const scopeMap = buildSectionScopeByClassKey(sectionDocs);
    const classKey = cleanScheduleClassKey(sectionLabel);
    return syncSectionNotificationIndex({
      db,
      idToken,
      sectionLabel,
      sectionScope: scopeMap.get(classKey) || null,
      nowMs,
    });
  }

  async function syncUserPushStateInSectionIndex(uid: string, idToken = ''): Promise<boolean> {
    return syncUserPushSubscriptionInSectionIndex({
      db,
      uid,
      idToken,
      nowMs: getNow(),
    });
  }

  const pushIndexMaintainer = createPushSectionIndexMaintainer({
    db,
    hasAdminDb: () => options.hasAdminDb !== false,
    now: getNow,
    onLog: options.onLog,
    retryBaseDelayMs: options.pushIndexSyncRetryBaseDelayMs,
    maxAttempts: options.pushIndexSyncMaxRetries,
  });

  function enqueueUserPushIndexSync(uid: string, idToken = ''): void {
    pushIndexMaintainer.enqueue(uid, idToken);
  }

  async function flushPendingPushIndexSyncs(timeoutMs = 1500) {
    return pushIndexMaintainer.flush(timeoutMs);
  }

  async function drainPendingPushIndexSyncs(idToken = '', maxBatch = 10) {
    return pushIndexMaintainer.drainDurablePending(idToken, maxBatch);
  }

  function recordBudgetAndEmitWarnings(
    dateString: string,
    metrics: SchedulerTickReadMetrics,
    correlationId: string,
    tickRunId: string,
    isIdleTick: boolean
  ): DailyReadBudgetSnapshot {
    lastTickReadMetrics = metrics;
    const warnings = readBudgetTracker.recordOperation(dateString, metrics.estimatedBilledReads, {
      isTick: true,
      isIdleTick,
    });
    for (const w of warnings) {
      emitStructuredLog(
        'scheduler_read_budget_warning',
        {
          correlationId,
          tickRunId,
          dateString: w.dateString,
          thresholdPercent: w.thresholdPercent,
          estimatedDailyReads: w.estimatedDailyReads,
          dailyQuota: w.dailyQuota,
          usagePercent: w.usagePercent,
          estimated: true,
        },
        'warn'
      );
    }
    return readBudgetTracker.getSnapshot(dateString);
  }

  async function runSchedulerTick(
    idToken = '',
    context?: { correlationId?: string }
  ): Promise<SchedulerTickSummary> {
    const wallStartMs = Date.now();
    const nowMs = getNow();
    const nowIso = new Date(nowMs).toISOString();
    const karachi = getKarachiDateTime(new Date(nowMs));
    const tickRunId = `tick_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
    const correlationId = cleanStr(context?.correlationId) || tickRunId;
    const deadlineWallMs = wallStartMs + maxProcessingMs;
    let currentStage: SchedulerExecutionStage = 'firestore_initial_load';
    let currentCollection: string | null = null;
    let currentOperation: string | null = null;

    const metricsHandle = createInstrumentedDbAdapter(db);
    const tickDb = metricsHandle.db;

    const readRequiredCollection = async (collectionName: string) => {
      try {
        return await tickDb.listDocs(collectionName, idToken, Number.MAX_SAFE_INTEGER);
      } catch (err: any) {
        if (!currentCollection) {
          currentCollection = collectionName;
        }
        if (!currentOperation) {
          currentOperation = 'listDocs';
        }
        throw err;
      }
    };

    const queryRequiredCollection = async (
      collectionName: string,
      filters: Array<{
        field: string;
        op?: 'EQUAL' | 'NOT_EQUAL' | 'IN' | 'GREATER_THAN' | 'GREATER_THAN_OR_EQUAL' | 'LESS_THAN' | 'LESS_THAN_OR_EQUAL';
        value: any;
      }>
    ) => {
      if (typeof tickDb.queryDocs !== 'function') {
        return readRequiredCollection(collectionName);
      }
      try {
        return await tickDb.queryDocs(collectionName, filters, idToken, Number.MAX_SAFE_INTEGER);
      } catch (err: any) {
        if (!currentCollection) {
          currentCollection = collectionName;
        }
        if (!currentOperation) {
          currentOperation = 'queryDocs';
        }
        throw err;
      }
    };

    const queryOptionalCollectionForDate = async (
      collectionName: string,
      dateField: string,
      dateValue: string
    ): Promise<Array<{ id: string; data: Record<string, any> }>> => {
      if (typeof tickDb.queryDocs === 'function') {
        return tickDb
          .queryDocs(collectionName, [{ field: dateField, op: 'EQUAL', value: dateValue }], idToken, Number.MAX_SAFE_INTEGER)
          .catch(() => []);
      }
      return listAllDocsPaginated(tickDb, collectionName, idToken);
    };

    const loadCachedOrFreshConfigDocs = async () => {
      if (
        metadataCacheTtlMs > 0 &&
        cachedConfigDocs &&
        wallStartMs - cachedConfigDocs.fetchedAtMs < metadataCacheTtlMs
      ) {
        metricsHandle.recordCacheHit();
        return cachedConfigDocs.docs;
      }
      metricsHandle.recordCacheMiss();
      const docs = await metricsHandle.withCategory('metadata_cache', () =>
        listAllDocsPaginated(tickDb, 'scheduleNotificationConfigs', idToken)
      );
      if (metadataCacheTtlMs > 0) {
        cachedConfigDocs = { fetchedAtMs: wallStartMs, docs };
      }
      return docs;
    };

    const loadCachedOrFreshSectionDocs = async () => {
      if (
        metadataCacheTtlMs > 0 &&
        cachedSectionDocs &&
        wallStartMs - cachedSectionDocs.fetchedAtMs < metadataCacheTtlMs
      ) {
        metricsHandle.recordCacheHit();
        return cachedSectionDocs.docs;
      }
      metricsHandle.recordCacheMiss();
      const docs = await metricsHandle.withCategory('metadata_cache', () =>
        listAllDocsPaginated(tickDb, 'sections', idToken)
      );
      if (metadataCacheTtlMs > 0) {
        cachedSectionDocs = { fetchedAtMs: wallStartMs, docs };
      }
      return docs;
    };

    const loadCachedOrFreshCalendarBundle = async () => {
      if (
        metadataCacheTtlMs > 0 &&
        cachedCalendarBundle &&
        wallStartMs - cachedCalendarBundle.fetchedAtMs < metadataCacheTtlMs
      ) {
        metricsHandle.recordCacheHit();
        return cachedCalendarBundle.bundle;
      }
      metricsHandle.recordCacheMiss();
      const bundle = await metricsHandle.withCategory('metadata_cache', () =>
        loadAcademicCalendarBundle(tickDb, idToken)
      );
      if (metadataCacheTtlMs > 0) {
        cachedCalendarBundle = { fetchedAtMs: wallStartMs, bundle };
      }
      return bundle;
    };

    const loadRelevantSchedulerLogs = async (): Promise<Array<{ id: string; data: Record<string, any> }>> => {
      if (typeof tickDb.queryDocs !== 'function') {
        return readRequiredCollection('notificationSchedulerLog');
      }
      const [todayLogs, unfinishedLogs] = await Promise.all([
        queryRequiredCollection('notificationSchedulerLog', [
          { field: 'dateString', op: 'EQUAL', value: karachi.dateString },
        ]),
        queryRequiredCollection('notificationSchedulerLog', [
          { field: 'status', op: 'IN', value: ['pending', 'failed', 'processing', 'claimed'] },
        ]),
      ]);
      const byId = new Map<string, { id: string; data: Record<string, any> }>();
      for (const doc of todayLogs) {
        byId.set(doc.id, doc);
      }
      for (const doc of unfinishedLogs) {
        if (!byId.has(doc.id)) {
          byId.set(doc.id, doc);
        }
      }
      return Array.from(byId.values());
    };

    const persistRuntimeStateThrottled = async (params: {
      tickStatus: SchedulerHealthSnapshot['lastSchedulerTickStatus'];
      pendingCount: number;
      processingDurationMs: number;
      hadActivity: boolean;
    }) => {
      const shouldWrite =
        lastRuntimeStatePersistMs === 0 ||
        params.hadActivity ||
        lastPersistedTickStatus !== params.tickStatus ||
        lastPersistedPendingCount !== params.pendingCount ||
        runtimeStateWriteIntervalMs === 0 ||
        wallStartMs - lastRuntimeStatePersistMs >= runtimeStateWriteIntervalMs;

      if (!shouldWrite) return;
      currentStage = 'firestore_runtime_state';
      currentCollection = 'notificationSchedulerState';
      currentOperation = 'setDoc';
      await tickDb
        .setDoc(
          'notificationSchedulerState',
          'runtime',
          {
            id: 'runtime',
            schedulerMode: 'external_cron_job',
            lastSuccessfulSchedulerTickAt: healthSnapshot.lastSuccessfulSchedulerTickAt,
            lastSchedulerTickStatus: params.tickStatus,
            pendingSchedulerWorkCount: params.pendingCount,
            lastSchedulerProcessingDurationMs: params.processingDurationMs,
            lastTickDateString: karachi.dateString,
            lastTickKarachiTime: karachi.time,
            updatedAt: nowIso,
          },
          idToken
        )
        .then(() => {
          lastRuntimeStatePersistMs = wallStartMs;
          lastPersistedTickStatus = params.tickStatus;
          lastPersistedPendingCount = params.pendingCount;
        })
        .catch((stateErr: any) => {
          const safeStateErr = sanitizeSchedulerError(stateErr, [cleanStr(options.cronSecret)]);
          emitStructuredLog(
            'scheduler_runtime_state_write_warning',
            {
              correlationId,
              tickRunId,
              stage: 'firestore_runtime_state',
              operationName: 'setDoc',
              collection: 'notificationSchedulerState',
              errorCode: safeStateErr.code,
              firebaseErrorCode: safeStateErr.firebaseErrorCode,
              rawErrorCode: safeStateErr.rawErrorCode,
              retryable: safeStateErr.retryable,
              errorMessage: safeStateErr.message,
              runtime: safeRuntimeDiagnostics,
            },
            'warn'
          );
        });
    };

    emitStructuredLog('scheduler_tick_start', {
      correlationId,
      tickRunId,
      dateString: karachi.dateString,
      karachiTime: karachi.time,
      planQueueEnabled: enablePlanQueue,
      maxProcessingMs,
      maxJobsPerTick,
      maxDevicesPerTick,
    });

    try {
      // =========================================================================
      // FAST PATH: Precomputed Daily Plan Queue (`notificationDailyPlans`)
      // Executes 1 indexed due-work query on idle ticks; 0 scans of schedules,
      // users, enrollments, CR/GR/teacher assignments, or pushSubscriptions.
      // =========================================================================
      if (enablePlanQueue) {
        currentStage = 'firestore_initial_load';
        currentCollection = 'notificationSchedulerState';
        currentOperation = 'getDoc';

        // 1. Verify bounded horizon plan metadata exists & is complete for today (cached in memory per day)
        let activePlanMeta: NotificationPlanMetaDoc | null = null;
        if (
          cachedPlanMeta &&
          cachedPlanMeta.meta &&
          cachedPlanMeta.meta.builtForDate === karachi.dateString &&
          cachedPlanMeta.meta.complete !== false
        ) {
          metricsHandle.recordCacheHit();
          activePlanMeta = cachedPlanMeta.meta;
        } else {
          metricsHandle.recordCacheMiss();
          const rawMeta = await metricsHandle.withCategory('metadata_cache', () =>
            tickDb.getDoc('notificationSchedulerState', 'planMeta', idToken)
          );
          if (
            rawMeta &&
            cleanStr(rawMeta.builtForDate) === karachi.dateString &&
            rawMeta.studentMorningMinutes === SCHEDULE_MORNING_SUMMARY_MINUTES_PKT &&
            rawMeta.complete !== false
          ) {
            activePlanMeta = rawMeta as NotificationPlanMetaDoc;
            cachedPlanMeta = { fetchedAtMs: wallStartMs, meta: activePlanMeta };
          } else {
            // Once-per-day bounded horizon maintenance pass (lease-guarded & resumable across ticks/cold starts)
            await metricsHandle.withCategory('plan_maintenance', () =>
              rebuildAllDailyPlans(idToken, tickDb, {
                skipIfAlreadyBuiltToday: true,
                deadlineMs: deadlineWallMs > Date.now() + 2000 ? deadlineWallMs - 1500 : undefined,
              })
            );
            activePlanMeta = cachedPlanMeta?.meta || null;
          }
        }

        // 2. Execute ONE indexed due-work query:
        //    WHERE dateString == todayPKT AND status == 'pending' AND nextActionAt <= now ORDER BY nextActionAt ASC LIMIT maxJobsPerTick
        currentCollection = 'notificationDailyPlans';
        currentOperation = 'queryDocs';
        const duePlans = await metricsHandle.withCategory('due_plan_query', () =>
          queryDueDailyPlans({
            db: tickDb,
            nowMs,
            limit: maxJobsPerTick,
            idToken,
          })
        );

        if (duePlans.length > 0 && options.hasAdminDb !== false) {
          await pushIndexMaintainer.drainDurablePending(idToken, 10).catch(() => {});
        }

        let morningAlertsTriggered = 0;
        let pre30AlertsTriggered = 0;
        let combinedAlertsTriggered = 0;
        let teacherMorningAlertsTriggered = 0;
        let teacherPre30AlertsTriggered = 0;
        let teacherCombinedAlertsTriggered = 0;
        let jobsClaimed = 0;
        let jobsCompleted = 0;
        let jobsDeferred = 0;
        let jobsRetried = 0;
        let jobsExpired = 0;
        let skippedAlreadySent = 0;
        let pendingCount = 0;
        let batchStoppedByBudget = false;
        let devicesProcessedThisTick = 0;
        let pushAcceptedByService = 0;
        let pushFailed = 0;
        let pushRemoved = 0;
        let pushSkippedDuplicate = 0;
        let duePlansProcessed = 0;

        const details: SchedulerTickSummary['details'] = [];
        const teacherDetails: SchedulerTickSummary['teacherDetails'] = [];

        for (const plan of duePlans) {
          const budgetExhausted =
            Date.now() >= deadlineWallMs ||
            jobsClaimed >= maxJobsPerTick ||
            devicesProcessedThisTick >= maxDevicesPerTick;

          if (budgetExhausted) {
            batchStoppedByBudget = true;
            jobsDeferred += 1;
            pendingCount += 1;
            continue;
          }

          currentStage = 'schedule_evaluation';
          const action = evaluateDuePlanAction(plan, nowMs, karachi.dateString);

          if (action.kind === 'expired' && plan.laterClasses?.length && plan.dateString === karachi.dateString) {
            await tickDb.setDoc('notificationDailyPlans', plan.id, computePlanNextActionState(plan, nowMs), idToken);
            jobsExpired++;
            continue;
          }
          if (action.kind === 'expired') {
            const expiredPlan: NotificationDailyPlan = {
              ...computePlanNextActionState(plan, nowMs),
              status:
                plan.morningStatus === 'accepted_by_push_service' ||
                plan.morningStatus === 'covered_by_combined' ||
                plan.pre30Status === 'accepted_by_push_service' ||
                plan.pre30Status === 'covered_by_combined'
                  ? 'completed'
                  : 'expired',
              nextActionAt: null,
              nextActionAtMs: null,
              updatedAt: nowIso,
            };
            await tickDb.setDoc('notificationDailyPlans', plan.id, expiredPlan, idToken).catch(() => {});
            jobsExpired += 1;
            duePlansProcessed += 1;
            continue;
          }

          if (action.kind === 'not_due') {
            if (action.nextActionAtMs !== plan.nextActionAtMs) {
              const adjusted = computePlanNextActionState(plan, nowMs);
              await tickDb
                .setDoc('notificationDailyPlans', plan.id, { ...adjusted, updatedAt: nowIso }, idToken)
                .catch(() => {});
            }
            continue;
          }

          duePlansProcessed += 1;

          // Build exact deterministic claimDocs & dispatch payload for the due action
          const isTeacherPlan = plan.planType === 'teacher';
          const firstClass = plan.firstClass;
          const safeTeacherUid = plan.teacherUid ? safeIdSegment(plan.teacherUid) : '';

          let primaryKey = '';
          let claimDocs: Array<{ key: string; doc: Record<string, any> }> = [];
          let docIdPrefix = '';
          let eventType = '';
          let payload = plan.morningPayload;
          let actionTab = isTeacherPlan ? 'today-classes' : 'schedule';

          if (action.kind === 'combined' && plan.combinedJobKey && plan.combinedPayload && plan.morningJobKey && plan.pre30JobKey) {
            primaryKey = plan.combinedJobKey;
            payload = plan.combinedPayload;
            if (isTeacherPlan) {
              eventType = 'teacher_schedule_morning_and_pre30_combined';
              docIdPrefix = `teacher_sched_combined_${safeTeacherUid}_${plan.dateString}_${safeIdSegment(firstClass?.entryId || 'first')}_${timeStringToMinutes(firstClass?.startTime || '')}`;
              claimDocs = [
                {
                  key: plan.combinedJobKey,
                  doc: {
                    jobType: 'teacher_morning_and_pre_30m_combined',
                    teacherUid: plan.teacherUid,
                    classId: plan.classId,
                    classKey: plan.classKey,
                    dateString: plan.dateString,
                    entryId: firstClass?.entryId || '',
                    activeCount: plan.activeCount,
                  },
                },
                {
                  key: plan.morningJobKey,
                  doc: {
                    jobType: 'teacher_morning_summary',
                    teacherUid: plan.teacherUid,
                    dateString: plan.dateString,
                    activeCount: plan.activeCount,
                    coveredByCombinedKey: plan.combinedJobKey,
                  },
                },
                {
                  key: plan.pre30JobKey,
                  doc: {
                    jobType: 'teacher_pre_30m_class',
                    teacherUid: plan.teacherUid,
                    classId: plan.classId,
                    classKey: plan.classKey,
                    dateString: plan.dateString,
                    entryId: firstClass?.entryId || '',
                    coveredByCombinedKey: plan.combinedJobKey,
                  },
                },
              ];
            } else {
              eventType = 'schedule_morning_and_pre30_combined';
              docIdPrefix = `sched_combined_${plan.classKey}_${plan.dateString}_${safeIdSegment(firstClass?.entryId || 'first')}_${timeStringToMinutes(firstClass?.startTime || '')}`;
              claimDocs = [
                {
                  key: plan.combinedJobKey,
                  doc: {
                    jobType: 'morning_and_pre_30m_combined',
                    classId: plan.classId,
                    classKey: plan.classKey,
                    dateString: plan.dateString,
                    entryId: firstClass?.entryId || '',
                  },
                },
                {
                  key: plan.morningJobKey,
                  doc: {
                    jobType: 'morning_summary',
                    classId: plan.classId,
                    classKey: plan.classKey,
                    dateString: plan.dateString,
                    coveredByCombinedKey: plan.combinedJobKey,
                  },
                },
                {
                  key: plan.pre30JobKey,
                  doc: {
                    jobType: 'pre_30m_first_class',
                    classId: plan.classId,
                    classKey: plan.classKey,
                    dateString: plan.dateString,
                    entryId: firstClass?.entryId || '',
                    coveredByCombinedKey: plan.combinedJobKey,
                  },
                },
              ];
            }
          } else if (action.kind === 'morning' && plan.morningJobKey && plan.morningPayload) {
            primaryKey = plan.morningJobKey;
            payload = plan.morningPayload;
            if (isTeacherPlan) {
              eventType = 'teacher_schedule_morning_summary';
              docIdPrefix = `teacher_sched_morning_${safeTeacherUid}_${plan.dateString}`;
              claimDocs = [
                {
                  key: plan.morningJobKey,
                  doc: {
                    jobType: 'teacher_morning_summary',
                    teacherUid: plan.teacherUid,
                    dateString: plan.dateString,
                    activeCount: plan.activeCount,
                  },
                },
              ];
            } else {
              eventType = 'schedule_morning_summary';
              docIdPrefix = `sched_morning_${plan.classKey}_${plan.dateString}`;
              claimDocs = [
                {
                  key: plan.morningJobKey,
                  doc: {
                    jobType: 'morning_summary',
                    classId: plan.classId,
                    classKey: plan.classKey,
                    dateString: plan.dateString,
                  },
                },
              ];
            }
          } else if (action.kind === 'pre30' && plan.pre30JobKey && plan.pre30Payload) {
            primaryKey = plan.pre30JobKey;
            payload = plan.pre30Payload;
            if (isTeacherPlan) {
              eventType = 'teacher_class_reminder_30m';
              docIdPrefix = `teacher_sched_pre30_${safeTeacherUid}_${plan.classKey}_${plan.dateString}_${safeIdSegment(firstClass?.entryId || 'first')}_${timeStringToMinutes(firstClass?.startTime || '')}`;
              claimDocs = [
                {
                  key: plan.pre30JobKey,
                  doc: {
                    jobType: 'teacher_pre_30m_class',
                    teacherUid: plan.teacherUid,
                    classId: plan.classId,
                    classKey: plan.classKey,
                    dateString: plan.dateString,
                    entryId: firstClass?.entryId || '',
                  },
                },
              ];
            } else {
              eventType = 'class_reminder_30m';
              docIdPrefix = `sched_pre30_${plan.classKey}_${plan.dateString}_${firstClass?.entryId || 'first'}_${timeStringToMinutes(firstClass?.startTime || '')}`;
              claimDocs = [
                {
                  key: plan.pre30JobKey,
                  doc: {
                    jobType: 'pre_30m_first_class',
                    classId: plan.classId,
                    classKey: plan.classKey,
                    dateString: plan.dateString,
                    entryId: firstClass?.entryId || '',
                  },
                },
              ];
            }
          }

          if (!primaryKey || claimDocs.length === 0 || !payload) {
            continue;
          }

          // Atomic lease / idempotency claim transaction on ONLY this job's log docs
          currentStage = 'firestore_claim_transaction';
          currentCollection = 'notificationSchedulerLog';
          currentOperation = 'runTransaction';
          const claimRes = await metricsHandle.withCategory('claim_transaction', () =>
            claimOrLeaseSchedulerJob({
              claimDocs,
              nowMs,
              leaseOwnerId: tickRunId,
              idToken,
              activeDb: tickDb,
            })
          );

          if (!claimRes.claimed) {
            if (claimRes.reason === 'already_sent') {
              skippedAlreadySent += 1;
              const syncedPlan: NotificationDailyPlan = {
                ...plan,
                ...(action.kind === 'combined'
                  ? {
                      combinedStatus: 'accepted_by_push_service',
                      morningStatus: 'covered_by_combined',
                      pre30Status: 'covered_by_combined',
                    }
                  : action.kind === 'morning'
                    ? { morningStatus: 'accepted_by_push_service' }
                    : { pre30Status: 'accepted_by_push_service' }),
                retryCount: 0,
                nextRetryAtMs: null,
                updatedAt: nowIso,
              };
              const nextState = computePlanNextActionState(syncedPlan, nowMs);
              await tickDb.setDoc('notificationDailyPlans', plan.id, nextState, idToken).catch(() => {});
            } else if (claimRes.reason === 'expired') {
              jobsExpired += 1;
              const syncedPlan: NotificationDailyPlan = {
                ...plan,
                ...(action.kind === 'combined'
                  ? { morningStatus: 'expired', pre30Status: 'expired' }
                  : action.kind === 'morning'
                    ? { morningStatus: 'expired' }
                    : { pre30Status: 'expired' }),
                retryCount: 0,
                nextRetryAtMs: null,
                updatedAt: nowIso,
              };
              const nextState = computePlanNextActionState(syncedPlan, nowMs);
              await tickDb.setDoc('notificationDailyPlans', plan.id, nextState, idToken).catch(() => {});
            } else if (claimRes.reason === 'retry_backoff') {
              pendingCount += 1;
            } else {
              skippedAlreadySent += 1;
            }
            continue;
          }

          jobsClaimed += 1;
          if (claimRes.isRetry || claimRes.isLeaseReclaim) {
            jobsRetried += 1;
          }

          // Resolve ONLY this plan's authorized recipients (ZERO global scans!)
          currentStage = 'push_subscription_load';
          let recipients: Array<{ uid: string; email?: string; role?: string }> = [];
          let pushRecipientUids: string[] | undefined = undefined;
          const removedSubscriptionUids = new Set<string>();
          const liveUsersByUid = new Map<string, Record<string, any>>();

          if (isTeacherPlan && plan.teacherUid) {
            const teacherUser = await metricsHandle.withCategory('recipient_index', () =>
              tickDb.getDoc('users', plan.teacherUid!, idToken)
            );
            const teacherEligible = teacherUser
              ? isAccountEligible(teacherUser) &&
                cleanStr(teacherUser.teacherStatus).toLowerCase() !== 'revoked'
              : false;
            if (teacherUser) {
              liveUsersByUid.set(plan.teacherUid, { ...teacherUser, uid: plan.teacherUid });
            }
            if (teacherEligible) {
              recipients = [{ uid: plan.teacherUid, role: 'teacher' }];
              pushRecipientUids = [plan.teacherUid];
            }
          } else {
            let sectionIndex = (await metricsHandle.withCategory('recipient_index', () =>
              tickDb.getDoc('sectionNotificationIndexes', plan.classKey, idToken).catch(() => null)
            )) as SectionNotificationIndexDoc | null;

            if (!sectionIndex || !Array.isArray(sectionIndex.members)) {
              sectionIndex = await metricsHandle.withCategory('recipient_index', () =>
                syncSectionNotificationIndex({
                  db: tickDb,
                  idToken,
                  sectionLabel: plan.classId,
                  sectionScope: {
                    classId: plan.academicClassId,
                    className: plan.className,
                    sectionId: plan.sectionId,
                    sectionName: plan.sectionName,
                    assignedClass: plan.classId,
                  },
                  nowMs,
                })
              );
            }

            // Live authoritative eligibility verification strictly for THIS section's indexed UIDs
            const eligibleUids = Array.isArray(sectionIndex.eligibleUids)
              ? sectionIndex.eligibleUids
              : sectionIndex.members.map((m) => m.uid);
            const indexedSubscribedSet = new Set(
              Array.isArray(sectionIndex.subscribedUids)
                ? sectionIndex.subscribedUids
                : sectionIndex.members.filter((m) => m.hasPushSubscription).map((m) => m.uid)
            );

            if (eligibleUids.length > 0) {
              await metricsHandle.withCategory('recipient_index', async () => {
                if (typeof tickDb.queryDocs === 'function') {
                  for (let i = 0; i < eligibleUids.length; i += 30) {
                    const chunk = eligibleUids.slice(i, i + 30);
                    const uDocs = await tickDb
                      .queryDocs('users', [{ field: 'uid', op: 'IN', value: chunk }], idToken, 30)
                      .catch(() => []);
                    for (const u of uDocs) {
                      const uid = cleanStr(u.data?.uid || u.id);
                      if (uid) liveUsersByUid.set(uid, { ...u.data, uid });
                    }
                  }
                }
                // Fallback direct doc lookup in bounded parallel batches for indexed members whose `users` doc lacked `uid` field
                const missingMemberUids = eligibleUids.filter((uid) => !liveUsersByUid.has(uid));
                for (let i = 0; i < missingMemberUids.length; i += 15) {
                  const batch = missingMemberUids.slice(i, i + 15);
                  const fetched = await Promise.all(
                    batch.map(async (uid) => ({
                      uid,
                      uDoc: await tickDb.getDoc('users', uid, idToken),
                    }))
                  );
                  for (const item of fetched) {
                    if (item.uDoc) liveUsersByUid.set(item.uid, { ...item.uDoc, uid: item.uid });
                  }
                }
              });
            }

            const activePushUids: string[] = [];
            const driftedExcludedUids = new Set<string>();
            for (const member of sectionIndex.members) {
              const uDoc = liveUsersByUid.get(member.uid);
              if (!uDoc) {
                driftedExcludedUids.add(member.uid);
                continue;
              }
              const academicClass = cleanStr(uDoc.classId);
              const section = cleanStr(uDoc.sectionId);
              const assignedClass = cleanStr(uDoc.assignedClass);
              if (
                !isAccountEligible(uDoc) ||
                (plan.academicClassId && academicClass &&
                  academicClass !== plan.academicClassId && academicClass !== plan.classId) ||
                (plan.sectionId && section && section.toLowerCase() !== plan.sectionId.toLowerCase()) ||
                (assignedClass && !doClassSectionLabelsMatch(plan.classId, { assignedClass }))
              ) {
                driftedExcludedUids.add(member.uid);
                continue;
              }
              recipients.push({ uid: member.uid, role: member.role });
              if (indexedSubscribedSet.has(member.uid)) {
                activePushUids.push(member.uid);
              }
            }
            pushRecipientUids = activePushUids;

            // Self-heal drifted sectionNotificationIndexes (suspended/deleted/transferred users)
            if (driftedExcludedUids.size > 0) {
              const healedMembers = sectionIndex.members.filter((m) => !driftedExcludedUids.has(m.uid));
              const healedEligible = healedMembers.map((m) => m.uid);
              const healedSubscribed = healedMembers
                .filter((m) => m.hasPushSubscription)
                .map((m) => m.uid);
              const healedVersion = crypto
                .createHash('sha256')
                .update(JSON.stringify({ eligibleUids: healedEligible, subscribedUids: healedSubscribed }))
                .digest('hex')
                .slice(0, 16);
              sectionIndex = {
                ...sectionIndex,
                members: healedMembers,
                eligibleUids: healedEligible,
                subscribedUids: healedSubscribed,
                eligibleCount: healedEligible.length,
                subscribedCount: healedSubscribed.length,
                version: healedVersion,
                updatedAt: nowIso,
              };
              await tickDb
                .setDoc('sectionNotificationIndexes', plan.classKey, sectionIndex, idToken)
                .catch(() => {});
            }
          }

          currentStage = 'notification_dispatch';
          currentCollection = 'notifications';
          currentOperation = 'fanOutNotificationsAndPush';
          const remainingDeviceBudget = Math.max(1, maxDevicesPerTick - devicesProcessedThisTick);

          const delivery =
            recipients.length > 0
              ? await fanOutNotificationsAndPush({
                  db: tickDb,
                  idToken,
                  docIdPrefix,
                  recipients,
                  pushRecipientUids,
                  onSubscriptionRemoved: uid => removedSubscriptionUids.add(uid),
                  pushExpiresAtMs: (action.kind === 'morning' ? plan.morningCutoffAtMs : plan.pre30ClassStartAtMs) ?? undefined,
                  category: 'scheduleReminders',
                  eventType,
                  title: payload.title,
                  body: payload.body,
                  url: payload.url,
                  eventId: primaryKey,
                  nowMs,
                  actionTab,
                  classId: plan.academicClassId || null,
                  sectionId: plan.sectionId || null,
                  assignedClass: plan.classId || null,
                  subjectId: firstClass?.subjectId || null,
                  subjectName: firstClass?.subjectName || null,
                  subjectCode: firstClass?.subjectCode || null,
                  usersByUid: liveUsersByUid,
                  extraFields: {
                    occurrenceDate: plan.dateString,
                    displayTime: firstClass?.startTime || null,
                    room: firstClass?.room || null,
                    teacherName: firstClass?.teacherName || null,
                    ...(isTeacherPlan ? { classCount: plan.activeCount } : {}),
                  },
                  maxDevices: remainingDeviceBudget,
                  deadlineMs: deadlineWallMs,
                  concurrency: pushConcurrency,
                  sendNotificationFn: options.sendNotificationFn,
                })
              : {
                  recipientCount: 0,
                  inAppSent: 0,
                  inAppSkippedDuplicate: 0,
                  inAppFailed: 0,
                  pushSent: 0,
                  pushAcceptedByService: 0,
                  pushRemoved: 0,
                  pushFailed: 0,
                  pushSkippedDuplicate: 0,
                  deviceAttemptedCount: 0,
                  remainingDeviceCount: 0,
                  stoppedEarly: false,
                  deliveryNote: '',
                };

          devicesProcessedThisTick += delivery.deviceAttemptedCount;
          pushAcceptedByService += delivery.pushAcceptedByService;
          pushFailed += delivery.pushFailed;
          pushRemoved += delivery.pushRemoved;
          pushSkippedDuplicate += delivery.pushSkippedDuplicate;

          // Self-heal section index when 404/410 push removal happened during dispatch
          if (!isTeacherPlan && removedSubscriptionUids.size > 0) {
            for (const pUid of removedSubscriptionUids) {
              await syncUserPushSubscriptionInSectionIndex({
                db: tickDb,
                uid: pUid,
                idToken,
                nowMs,
              }).catch(() => {});
            }
          }

          currentStage = 'firestore_finalize_job';
          currentCollection = 'notificationSchedulerLog';

          if (delivery.stoppedEarly || delivery.remainingDeviceCount > 0) {
            batchStoppedByBudget = true;
            jobsDeferred += 1;
            pendingCount += 1;
            await finalizeSchedulerJobOutcome({
              claimDocs,
              status: 'pending',
              nowMs,
              idToken,
              activeDb: tickDb,
              extra: {
                recipientCount: recipients.length,
                inAppSent: delivery.inAppSent,
                pushAcceptedByService: delivery.pushAcceptedByService,
                pushFailed: delivery.pushFailed,
                pushRemoved: delivery.pushRemoved,
                pendingDeviceCount: delivery.remainingDeviceCount,
              },
            });
            continue;
          }

          if (delivery.pushFailed > 0 || delivery.inAppFailed > 0) {
            const nextRetryCount = claimRes.prevRetryCount + 1;
            if (nextRetryCount >= maxRetryAttempts) {
              jobsExpired += 1;
              await finalizeSchedulerJobOutcome({
                claimDocs,
                status: 'expired',
                nowMs,
                idToken,
                activeDb: tickDb,
                extra: {
                  recipientCount: recipients.length,
                  retryCount: nextRetryCount,
                  pushAcceptedByService: delivery.pushAcceptedByService,
                  pushFailed: delivery.pushFailed,
                  inAppFailed: delivery.inAppFailed,
                  pushRemoved: delivery.pushRemoved,
                  expiredReason: 'MAX_RETRIES_EXCEEDED',
                },
              });
              const expiredAfterFail: NotificationDailyPlan = {
                ...plan,
                ...(action.kind === 'combined'
                  ? { morningStatus: 'expired', pre30Status: 'expired' }
                  : action.kind === 'morning'
                    ? { morningStatus: 'expired' }
                    : { pre30Status: 'expired' }),
                retryCount: nextRetryCount,
                nextRetryAtMs: null,
                updatedAt: nowIso,
              };
              await tickDb
                .setDoc(
                  'notificationDailyPlans',
                  plan.id,
                  computePlanNextActionState(expiredAfterFail, nowMs),
                  idToken
                )
                .catch(() => {});
            } else {
              const backoffMs = retryBaseDelayMs * Math.pow(2, nextRetryCount - 1);
              const nextRetryAtMs = nowMs + backoffMs;
              pendingCount += 1;
              await finalizeSchedulerJobOutcome({
                claimDocs,
                status: 'failed',
                nowMs,
                idToken,
                activeDb: tickDb,
                extra: {
                  recipientCount: recipients.length,
                  retryCount: nextRetryCount,
                  nextRetryAtMs,
                  pushAcceptedByService: delivery.pushAcceptedByService,
                  pushFailed: delivery.pushFailed,
                  inAppFailed: delivery.inAppFailed,
                  pushRemoved: delivery.pushRemoved,
                  pendingDeviceCount: delivery.pushFailed,
                },
              });
              await tickDb
                .setDoc(
                  'notificationDailyPlans',
                  plan.id,
                  {
                    ...plan,
                    status: 'pending',
                    retryCount: nextRetryCount,
                    nextRetryAtMs,
                    nextActionAt: new Date(nextRetryAtMs),
                    nextActionAtMs: nextRetryAtMs,
                    updatedAt: nowIso,
                  },
                  idToken
                )
                .catch(() => {});
            }
            continue;
          }

          // Accepted cleanly -> finalize log & advance plan `nextActionAt` (or mark `completed`)
          await finalizeSchedulerJobOutcome({
            claimDocs,
            status: 'accepted_by_push_service',
            nowMs,
            idToken,
            activeDb: tickDb,
            extra: {
              recipientCount: recipients.length,
              inAppSent: delivery.inAppSent,
              pushAcceptedByService: delivery.pushAcceptedByService,
              pushRemoved: delivery.pushRemoved,
              pushFailed: 0,
              pendingDeviceCount: 0,
            },
          });

          const updatedPlanBase: NotificationDailyPlan = {
            ...plan,
            ...(action.kind === 'combined'
              ? {
                  combinedStatus: 'accepted_by_push_service',
                  morningStatus: 'covered_by_combined',
                  pre30Status: 'covered_by_combined',
                }
              : action.kind === 'morning'
                ? { morningStatus: 'accepted_by_push_service' }
                : { pre30Status: 'accepted_by_push_service' }),
            retryCount: 0,
            nextRetryAtMs: null,
            updatedAt: nowIso,
          };
          const finalizedPlan = computePlanNextActionState(updatedPlanBase, nowMs);
          await tickDb.setDoc('notificationDailyPlans', plan.id, finalizedPlan, idToken).catch(() => {});

          jobsCompleted += 1;
          if (!isTeacherPlan) {
            if (action.kind === 'combined') combinedAlertsTriggered += 1;
            if (action.kind === 'morning') morningAlertsTriggered += 1;
            if (action.kind === 'pre30') pre30AlertsTriggered += 1;
            details.push({
              classId: plan.classId,
              hasClassesToday: true,
              activeCount: plan.activeCount,
              morningAction:
                action.kind === 'combined'
                  ? 'covered_by_combined'
                  : action.kind === 'morning'
                    ? 'sent'
                    : plan.morningStatus,
              pre30Action:
                action.kind === 'combined'
                  ? 'covered_by_combined'
                  : action.kind === 'pre30'
                    ? 'sent'
                    : plan.pre30Status,
              ...(action.kind === 'combined' ? { combinedAction: 'sent' } : {}),
            });
          } else if (plan.teacherUid) {
            if (action.kind === 'combined') teacherCombinedAlertsTriggered += 1;
            if (action.kind === 'morning') teacherMorningAlertsTriggered += 1;
            if (action.kind === 'pre30') teacherPre30AlertsTriggered += 1;
            teacherDetails.push({
              teacherUid: plan.teacherUid,
              activeCount: plan.activeCount,
              morningAction:
                action.kind === 'combined'
                  ? 'covered_by_combined'
                  : action.kind === 'morning'
                    ? 'sent'
                    : plan.morningStatus,
              pre30Triggered: action.kind === 'pre30' ? 1 : 0,
              pre30AlreadySent: 0,
              ...(action.kind === 'combined' ? { combinedAction: 'sent' } : {}),
            });
          }
        }

        metricsHandle.recordDuePlans(duePlans.length, duePlansProcessed);
        const processingDurationMs = Math.max(0, Date.now() - wallStartMs);
        const hasMoreWork = pendingCount > 0 || batchStoppedByBudget;
        const tickStatus: SchedulerHealthSnapshot['lastSchedulerTickStatus'] = hasMoreWork
          ? 'partial_backlog'
          : 'ok';

        healthSnapshot = {
          ...getHealthSnapshot(),
          lastSuccessfulSchedulerTickAt: new Date(nowMs).toISOString(),
          lastSchedulerTickStatus: tickStatus,
          pendingSchedulerWorkCount: pendingCount,
          lastSchedulerProcessingDurationMs: processingDurationMs,
          lastSchedulerErrorStage: null,
          lastSchedulerErrorCode: null,
          lastSchedulerCorrelationId: correlationId,
        };

        const hadActivity =
          jobsClaimed > 0 ||
          jobsCompleted > 0 ||
          jobsDeferred > 0 ||
          jobsRetried > 0 ||
          jobsExpired > 0;
        await persistRuntimeStateThrottled({
          tickStatus,
          pendingCount,
          processingDurationMs,
          hadActivity,
        });

        const readMetrics = metricsHandle.getMetrics();
        const readBudget = recordBudgetAndEmitWarnings(
          karachi.dateString,
          readMetrics,
          correlationId,
          tickRunId,
          duePlans.length === 0
        );

        emitStructuredLog('scheduler_tick_complete', {
          correlationId,
          tickRunId,
          planQueueUsed: true,
          dateString: karachi.dateString,
          karachiTime: karachi.time,
          processingDurationMs,
          status: tickStatus,
          duePlansFound: duePlans.length,
          duePlansProcessed,
          morningAlertsTriggered,
          pre30AlertsTriggered,
          combinedAlertsTriggered,
          teacherMorningAlertsTriggered,
          teacherPre30AlertsTriggered,
          teacherCombinedAlertsTriggered,
          jobsClaimed,
          jobsCompleted,
          jobsDeferred,
          jobsRetried,
          jobsExpired,
          skippedAlreadySent,
          pushAcceptedByService,
          pushFailed,
          pushRemoved,
          pushSkippedDuplicate,
          hasMoreWork,
          pendingCount,
          batchStoppedByBudget,
          readMetrics: {
            queryCount: readMetrics.queryCount,
            docLookupCount: readMetrics.docLookupCount,
            documentsReturned: readMetrics.documentsReturned,
            emptyQueryCount: readMetrics.emptyQueryCount,
            transactionsExecuted: readMetrics.transactionsExecuted,
            recipientSubscriptionDocsFetched: readMetrics.recipientSubscriptionDocsFetched,
            cacheHits: readMetrics.cacheHits,
            cacheMisses: readMetrics.cacheMisses,
            estimatedBilledReads: readMetrics.estimatedBilledReads,
            estimated: true,
          },
          readBudgetUsagePercent: readBudget.usagePercent,
        });

        return {
          success: true,
          planQueueUsed: true,
          dateString: karachi.dateString,
          karachiTime: karachi.time,
          processingDurationMs,
          hasMoreWork,
          pendingCount,
          batchStoppedByBudget,
          jobsClaimed,
          jobsCompleted,
          jobsDeferred,
          jobsRetried,
          jobsExpired,
          pushAcceptedByService,
          pushFailed,
          pushRemoved,
          pushSkippedDuplicate,
          evaluatedSections: details.length,
          morningAlertsTriggered,
          pre30AlertsTriggered,
          combinedAlertsTriggered,
          skippedNoClasses: 0,
          skippedAlreadySent,
          evaluatedTeachers: teacherDetails.length,
          teacherMorningAlertsTriggered,
          teacherPre30AlertsTriggered,
          teacherCombinedAlertsTriggered,
          details: details.slice(0, MAX_RESPONSE_DETAIL_ITEMS),
          teacherDetails: teacherDetails.slice(0, MAX_RESPONSE_DETAIL_ITEMS),
          readMetrics,
          readBudget,
        };
      }

      // =========================================================================
      // LEGACY TWO-PHASE PATH (preserved for non-production compatibility tests)
      // =========================================================================
      currentStage = 'firestore_initial_load';
      const [
        schedDocs,
        configDocs,
        sectionDocs,
        existingSchedulerLogDocs,
        calendarBundle,
      ] = await Promise.all([
        readRequiredCollection('schedules'),
        loadCachedOrFreshConfigDocs(),
        loadCachedOrFreshSectionDocs(),
        loadRelevantSchedulerLogs(),
        loadCachedOrFreshCalendarBundle(),
      ]);

      currentStage = 'schedule_evaluation';
      currentCollection = null;
      currentOperation = null;
      const schedules = await resolveAllPublishedSchedulesFromDocs(schedDocs, configDocs);
      const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);

      // Load today's overrides/exceptions ONLY when at least one published schedule exists
      currentStage = 'firestore_initial_load';
      const [overrideDocs, exceptionDocs] =
        schedules.length > 0
          ? await Promise.all([
              queryOptionalCollectionForDate('scheduleOverrides', 'date', karachi.dateString),
              queryOptionalCollectionForDate('classScheduleExceptions', 'occurrenceDate', karachi.dateString),
            ])
          : [[], []];

      // Expire stale previous-day unfinished jobs in notificationSchedulerLog
      currentStage = 'firestore_expire_stale_jobs';
      currentCollection = 'notificationSchedulerLog';
      currentOperation = 'setDoc';
      let jobsExpired = 0;
      const existingLogsByKey = new Map<string, Record<string, any>>();
      for (const logDoc of existingSchedulerLogDocs) {
        const d = logDoc.data || {};
        existingLogsByKey.set(logDoc.id, d);
        const docDate = cleanStr(d.dateString);
        const docStatus = cleanStr(d.status).toLowerCase();
        if (
          docDate &&
          docDate < karachi.dateString &&
          (docStatus === 'pending' || docStatus === 'failed' || docStatus === 'processing' || docStatus === 'claimed')
        ) {
          await db
            .setDoc(
              'notificationSchedulerLog',
              logDoc.id,
              {
                ...d,
                status: 'expired' as SchedulerJobStatus,
                leaseExpiresAtMs: 0,
                expiredReason: 'PAST_DATE',
                updatedAt: nowIso,
              },
              idToken
            )
            .catch(() => {});
          existingLogsByKey.set(logDoc.id, { ...d, status: 'expired' });
          jobsExpired += 1;
        }
      }

      currentStage = 'schedule_evaluation';
      currentCollection = null;
      currentOperation = null;

      // Helper to check if a job has unfinished persisted same-day work requiring resumption even after window passes
      const hasResumableSameDayJob = (jobKey: string | null | undefined): boolean => {
        if (!jobKey) return false;
        const rec = existingLogsByKey.get(jobKey);
        if (!rec || cleanStr(rec.dateString) !== karachi.dateString) return false;
        const s = cleanStr(rec.status).toLowerCase();
        if (s === 'pending') return true;
        if (s === 'failed') return Number(rec.retryCount || 0) < maxRetryAttempts;
        if (s === 'processing' || s === 'claimed') {
          const exp = Number(rec.leaseExpiresAtMs || 0);
          return exp > 0 ? exp <= nowMs : false;
        }
        return false;
      };

      // Immutable terminal-state fast-skip: once a claim doc is `accepted_by_push_service` (or `sent`),
      // it can never re-open on the same day, so skip heavy recipient loads and redundant transactions.
      const isJobAlreadyTerminallySent = (claimDocs: Array<{ key: string; doc: Record<string, any> }>): boolean => {
        for (const entry of claimDocs) {
          const rec = existingLogsByKey.get(entry.key);
          if (rec && isTerminalSuccessStatus(cleanStr(rec.status))) {
            return true;
          }
        }
        return false;
      };

      // If morning or pre30 already succeeded independently (e.g. same-day timetable edit after 7:00 AM),
      // do not suppress the remaining standalone alert behind a combined job.
      const isSeparateCompanionAlreadySent = (
        companionKey: string | null | undefined,
        combinedKey: string | null | undefined
      ): boolean => {
        if (!companionKey) return false;
        const rec = existingLogsByKey.get(companionKey);
        if (!rec) return false;
        if (combinedKey && cleanStr(rec.coveredByCombinedKey) === combinedKey) return false;
        return isTerminalSuccessStatus(cleanStr(rec.status));
      };

      let skippedNoClasses = 0;
      let skippedAlreadySent = 0;
      const details: SchedulerTickSummary['details'] = [];
      const teacherDetails: SchedulerTickSummary['teacherDetails'] = [];
      const overridesByClassKey = new Map<string, ScheduleOverrideItem[]>();
      const candidateJobs: SchedulerDispatchJob[] = [];

      // Lazy-loaded heavy snapshots (populated ONLY when unsent due jobs require them)
      let usersLoadedFull = false;
      let sectionRecipientsLoaded = false;
      const usersByUid = new Map<string, Record<string, any>>();
      const usersByEmail = new Map<string, { uid: string; email: string; revoked: boolean }>();
      let enrollmentDocs: Array<{ id: string; data: Record<string, any> }> = [];
      let crAssignmentDocs: Array<{ id: string; data: Record<string, any> }> = [];
      let grAssignmentDocs: Array<{ id: string; data: Record<string, any> }> = [];

      const indexUserDoc = (docId: string, d: Record<string, any>) => {
        const uid = cleanStr(d.uid || docId);
        const email = cleanStr(d.email).toLowerCase();
        if (uid) {
          usersByUid.set(uid, { ...d, uid });
        }
        const status = cleanStr(d.status || 'active').toLowerCase();
        const revoked =
          cleanStr(d.teacherStatus).toLowerCase() === 'revoked' ||
          status === 'suspended' ||
          status === 'deleted' ||
          status === 'inactive' ||
          d.isDeleted === true ||
          d.disabled === true;
        if (email) {
          usersByEmail.set(email, { uid, email, revoked });
        }
      };

      const ensureSectionRecipientCollectionsLoaded = async () => {
        if (sectionRecipientsLoaded) return;
        currentStage = 'firestore_initial_load';
        const [uDocs, eDocs, crDocs, grDocs] = await Promise.all([
          usersLoadedFull ? Promise.resolve([]) : readRequiredCollection('users'),
          listAllDocsPaginated(db, 'studentEnrollments', idToken),
          listAllDocsPaginated(db, 'crAssignments', idToken),
          listAllDocsPaginated(db, 'grAssignments', idToken),
        ]);
        if (!usersLoadedFull) {
          for (const u of uDocs) {
            indexUserDoc(u.id, u.data || {});
          }
          usersLoadedFull = true;
        }
        enrollmentDocs = eDocs;
        crAssignmentDocs = crDocs;
        grAssignmentDocs = grDocs;
        sectionRecipientsLoaded = true;
        currentStage = 'schedule_evaluation';
        currentCollection = null;
        currentOperation = null;
      };

      let anyActiveClassToday = false;
      let anyTeacherPre30WindowActive = false;
      let maxClassEndMinutesToday = TEACHER_MORNING_SUMMARY_MINUTES_PKT + 60;

      // 1. Evaluate all published CR section schedules (reusing Phase 3 calendar-aware policy engine)
      for (const sched of schedules) {
        const classKey = cleanScheduleClassKey(sched.classId);
        const overrides = buildScheduleOverridesFromDocs({
          classId: sched.classId,
          dateString: karachi.dateString,
          overrideDocs,
          exceptionDocs,
        });
        overridesByClassKey.set(classKey, overrides);
        const sectionScope = sectionScopeByClassKey.get(classKey);
        const calendarContextForSection = {
          settings: calendarBundle.settings,
          entries: calendarBundle.entries,
          classId: sectionScope?.classId || null,
          className: sectionScope?.className || null,
          sectionId: sectionScope?.sectionId || null,
          sectionName: sectionScope?.sectionName || null,
          assignedClass: sectionScope?.assignedClass || sched.classId,
        };
        const evalRes = evaluateSectionScheduleAlertWindows({
          schedule: sched,
          overrides,
          calendarContext: calendarContextForSection,
          nowMs,
        });

        if (!evalRes.hasClassesToday) {
          skippedNoClasses += 1;
          details.push({
            classId: sched.classId,
            hasClassesToday: false,
            activeCount: 0,
            morningAction: evalRes.suppressedByCalendar ? 'calendar_suppressed' : 'no_classes',
            pre30Action: evalRes.suppressedByCalendar ? 'calendar_suppressed' : 'no_classes',
            ...(evalRes.suppressedByCalendar
              ? {
                  suppressedByCalendar: true,
                  calendarReason: evalRes.calendarDecision?.reasonCode || 'calendar_suppressed',
                }
              : {}),
          });
          continue;
        }

        anyActiveClassToday = true;
        // Track all active occurrences today so teacher pre-30m windows on later periods are never missed
        const todayOccs = getOccurrencesForDate(sched, karachi.dateString, overrides, calendarContextForSection);
        for (const occ of todayOccs) {
          if (occ.status === 'cancelled' || occ.isCancelled) continue;
          const startMin = timeStringToMinutes(occ.startTime);
          const endMin = timeStringToMinutes(occ.endTime);
          if (endMin > maxClassEndMinutesToday) {
            maxClassEndMinutesToday = endMin;
          }
          const triggerMin = Math.max(0, startMin - PRE_CLASS_REMINDER_LEAD_MINUTES);
          if (karachi.totalMinutes >= triggerMin && karachi.totalMinutes < startMin) {
            anyTeacherPre30WindowActive = true;
          }
        }

        const detailRow: SchedulerTickSummary['details'][number] = {
          classId: sched.classId,
          hasClassesToday: true,
          activeCount: evalRes.activeCount,
          morningAction: 'not_due',
          pre30Action: 'not_due',
        };
        details.push(detailRow);

        let cachedRecipients: Array<{ uid: string; email?: string; role?: string }> | null = null;
        const getRecipients = () => {
          if (!cachedRecipients) {
            cachedRecipients = resolveRecipientsForScheduleSectionFromSnapshot({
              sectionLabel: sched.classId,
              sectionId: sectionScope?.sectionId || undefined,
              className: sectionScope?.className || undefined,
              sectionName: sectionScope?.sectionName || undefined,
              enrollments: enrollmentDocs,
              usersByUid,
              crAssignments: crAssignmentDocs,
              grAssignments: grAssignmentDocs,
            });
          }
          return cachedRecipients;
        };

        const shouldRunCombined =
          Boolean(
            evalRes.combinedJobKey &&
              evalRes.combinedPayload &&
              evalRes.morningJobKey &&
              evalRes.pre30JobKey &&
              evalRes.firstActiveClass
          ) &&
          !isSeparateCompanionAlreadySent(evalRes.morningJobKey, evalRes.combinedJobKey) &&
          !isSeparateCompanionAlreadySent(evalRes.pre30JobKey, evalRes.combinedJobKey) &&
          (evalRes.combinedWindowActive || hasResumableSameDayJob(evalRes.combinedJobKey));

        if (shouldRunCombined) {
          const firstClass = evalRes.firstActiveClass!;
          const claimDocs = [
            {
              key: evalRes.combinedJobKey!,
              doc: {
                jobType: 'morning_and_pre_30m_combined',
                classId: sched.classId,
                classKey: evalRes.classKey,
                dateString: evalRes.dateString,
                entryId: firstClass.entryId,
              },
            },
            {
              key: evalRes.morningJobKey!,
              doc: {
                jobType: 'morning_summary',
                classId: sched.classId,
                classKey: evalRes.classKey,
                dateString: evalRes.dateString,
                coveredByCombinedKey: evalRes.combinedJobKey!,
              },
            },
            {
              key: evalRes.pre30JobKey!,
              doc: {
                jobType: 'pre_30m_first_class',
                classId: sched.classId,
                classKey: evalRes.classKey,
                dateString: evalRes.dateString,
                entryId: firstClass.entryId,
                coveredByCombinedKey: evalRes.combinedJobKey!,
              },
            },
          ];
          if (isJobAlreadyTerminallySent(claimDocs)) {
            skippedAlreadySent += 1;
            detailRow.combinedAction = 'already_sent';
            detailRow.morningAction = 'already_sent';
            detailRow.pre30Action = 'already_sent';
          } else {
            candidateJobs.push({
              kind: 'section_combined',
              primaryKey: evalRes.combinedJobKey!,
              claimDocs,
              dateString: evalRes.dateString,
              sectionLabel: sched.classId,
              classKey: evalRes.classKey,
              classId: sectionScope?.classId || null,
              sectionId: sectionScope?.sectionId || null,
              docIdPrefix: `sched_combined_${evalRes.classKey}_${evalRes.dateString}_${safeIdSegment(firstClass.entryId)}_${timeStringToMinutes(firstClass.startTime)}`,
              eventType: 'schedule_morning_and_pre30_combined',
              title: evalRes.combinedPayload!.title,
              body: evalRes.combinedPayload!.body,
              url: evalRes.combinedPayload!.url,
              actionTab: 'schedule',
              subjectId: firstClass.subjectId || null,
              subjectName: firstClass.subjectName,
              subjectCode: firstClass.subjectCode || firstClass.code || null,
              extraFields: {
                occurrenceDate: evalRes.dateString,
                displayTime: firstClass.startTime,
                room: firstClass.room || null,
                teacherName: firstClass.teacherName || null,
              },
              getRecipients,
              onStatusUpdate: (st) => {
                detailRow.combinedAction = st;
                detailRow.morningAction = st === 'sent' ? 'covered_by_combined' : st;
                detailRow.pre30Action = st === 'sent' ? 'covered_by_combined' : st;
              },
            });
          }
        } else {
          if (
            evalRes.morningJobKey &&
            evalRes.morningPayload &&
            (evalRes.morningWindowActive || hasResumableSameDayJob(evalRes.morningJobKey))
          ) {
            const claimDocs = [
              {
                key: evalRes.morningJobKey,
                doc: {
                  jobType: 'morning_summary',
                  classId: sched.classId,
                  classKey: evalRes.classKey,
                  dateString: evalRes.dateString,
                },
              },
            ];
            if (isJobAlreadyTerminallySent(claimDocs)) {
              skippedAlreadySent += 1;
              detailRow.morningAction = 'already_sent';
            } else {
              candidateJobs.push({
                kind: 'section_morning',
                primaryKey: evalRes.morningJobKey,
                claimDocs,
                dateString: evalRes.dateString,
                sectionLabel: sched.classId,
                classKey: evalRes.classKey,
                classId: sectionScope?.classId || null,
                sectionId: sectionScope?.sectionId || null,
                docIdPrefix: `sched_morning_${evalRes.classKey}_${evalRes.dateString}`,
                eventType: 'schedule_morning_summary',
                title: evalRes.morningPayload.title,
                body: evalRes.morningPayload.body,
                url: evalRes.morningPayload.url,
                actionTab: 'schedule',
                subjectName: evalRes.firstActiveClass?.subjectName || null,
                subjectCode: evalRes.firstActiveClass?.subjectCode || evalRes.firstActiveClass?.code || null,
                extraFields: {
                  occurrenceDate: evalRes.dateString,
                  displayTime: evalRes.firstActiveClass?.startTime || null,
                  room: evalRes.firstActiveClass?.room || null,
                },
                getRecipients,
                onStatusUpdate: (st) => {
                  detailRow.morningAction = st;
                },
              });
            }
          }

          if (
            evalRes.pre30JobKey &&
            evalRes.pre30Payload &&
            evalRes.firstActiveClass &&
            (evalRes.pre30WindowActive || hasResumableSameDayJob(evalRes.pre30JobKey))
          ) {
            const firstClass = evalRes.firstActiveClass;
            const claimDocs = [
              {
                key: evalRes.pre30JobKey,
                doc: {
                  jobType: 'pre_30m_first_class',
                  classId: sched.classId,
                  classKey: evalRes.classKey,
                  dateString: evalRes.dateString,
                  entryId: firstClass.entryId,
                },
              },
            ];
            if (isJobAlreadyTerminallySent(claimDocs)) {
              skippedAlreadySent += 1;
              detailRow.pre30Action = 'already_sent';
            } else {
              candidateJobs.push({
                kind: 'section_pre30',
                primaryKey: evalRes.pre30JobKey,
                claimDocs,
                dateString: evalRes.dateString,
                sectionLabel: sched.classId,
                classKey: evalRes.classKey,
                classId: sectionScope?.classId || null,
                sectionId: sectionScope?.sectionId || null,
                docIdPrefix: `sched_pre30_${evalRes.classKey}_${evalRes.dateString}_${firstClass.entryId}_${timeStringToMinutes(firstClass.startTime)}`,
                eventType: 'class_reminder_30m',
                title: evalRes.pre30Payload.title,
                body: evalRes.pre30Payload.body,
                url: evalRes.pre30Payload.url,
                actionTab: 'schedule',
                subjectId: firstClass.subjectId || null,
                subjectName: firstClass.subjectName || null,
                subjectCode: firstClass.subjectCode || firstClass.code || null,
                extraFields: {
                  occurrenceDate: evalRes.dateString,
                  displayTime: firstClass.startTime,
                  room: firstClass.room || null,
                  teacherName: firstClass.teacherName || null,
                },
                getRecipients,
                onStatusUpdate: (st) => {
                  detailRow.pre30Action = st;
                },
              });
            }
          }
        }
      }

      // Phase 2A: Load heavy section recipient collections ONLY if at least one unsent section job is due!
      if (candidateJobs.length > 0) {
        await ensureSectionRecipientCollectionsLoaded();
      }

      // Phase 2B: Evaluate teachers ONLY if at least one teacher alert window or resumable teacher job is active.
      const teacherMorningCutoffToday = Math.min(SCHEDULE_MORNING_CUTOFF_MINUTES_PKT, maxClassEndMinutesToday);
      const teacherMorningWindowPossible =
        anyActiveClassToday &&
        karachi.totalMinutes >= TEACHER_MORNING_SUMMARY_MINUTES_PKT &&
        karachi.totalMinutes <= teacherMorningCutoffToday;
      const hasAnyResumableTeacherJob = Array.from(existingLogsByKey.keys()).some(
        (key) => key.startsWith('teacher_') && hasResumableSameDayJob(key)
      );
      const shouldEvaluateTeachers =
        hasAnyResumableTeacherJob ||
        teacherMorningWindowPossible ||
        (anyActiveClassToday && anyTeacherPre30WindowActive);

      const teachersByUid = new Map<string, { uid: string; email: string; fromAssignment: boolean }>();

      if (shouldEvaluateTeachers) {
        currentStage = 'firestore_initial_load';
        const [teacherAssignmentDocs, legacyTeacherAssignmentDocs] = await Promise.all([
          listAllDocsPaginated(db, 'subjectTeacherAssignments', idToken),
          listAllDocsPaginated(db, 'teacherAssignments', idToken),
        ]);
        currentStage = 'schedule_evaluation';
        currentCollection = null;
        currentOperation = null;

        const activeAssignments = normalizeActiveTeacherAssignmentDocs([
          ...teacherAssignmentDocs,
          ...legacyTeacherAssignmentDocs,
        ]);

        for (const a of activeAssignments) {
          if (a.teacherUid && !teachersByUid.has(a.teacherUid)) {
            teachersByUid.set(a.teacherUid, {
              uid: a.teacherUid,
              email: cleanStr(a.teacherEmail).toLowerCase(),
              fromAssignment: true,
            });
          }
        }

        const unresolvedScheduleEmails = new Set<string>();
        for (const sched of schedules) {
          for (const item of sched.items || []) {
            const itemUid = cleanStr(item.teacherUid);
            const itemEmail = cleanStr(item.teacherEmail).toLowerCase();
            if (itemUid) {
              if (!teachersByUid.has(itemUid)) {
                teachersByUid.set(itemUid, {
                  uid: itemUid,
                  email: itemEmail,
                  fromAssignment: false,
                });
              } else if (itemEmail && !teachersByUid.get(itemUid)!.email) {
                teachersByUid.get(itemUid)!.email = itemEmail;
              }
            } else if (itemEmail) {
              const existingMatch = Array.from(teachersByUid.values()).find((t) => t.email === itemEmail);
              if (!existingMatch) {
                unresolvedScheduleEmails.add(itemEmail);
              }
            }
          }
        }

        // Resolve email-only schedule items via targeted single-field query (never scanning all students)
        if (unresolvedScheduleEmails.size > 0) {
          if (!usersLoadedFull) {
            if (typeof db.queryDocs === 'function') {
              for (const email of unresolvedScheduleEmails) {
                const matched = await db
                  .queryDocs('users', [{ field: 'email', op: 'EQUAL', value: email }], idToken, 5)
                  .catch(() => []);
                for (const u of matched) {
                  indexUserDoc(u.id, u.data || {});
                }
              }
            } else {
              const uDocs = await readRequiredCollection('users');
              for (const u of uDocs) {
                indexUserDoc(u.id, u.data || {});
              }
              usersLoadedFull = true;
            }
          }
          for (const email of unresolvedScheduleEmails) {
            const uRec = usersByEmail.get(email);
            if (uRec && uRec.uid && !uRec.revoked && !teachersByUid.has(uRec.uid)) {
              teachersByUid.set(uRec.uid, { uid: uRec.uid, email: uRec.email, fromAssignment: false });
            }
          }
        }

        const verifyTeacherEligibleForDispatch = async (teacher: {
          uid: string;
          email: string;
          fromAssignment: boolean;
        }): Promise<boolean> => {
          let userDoc = usersByUid.get(teacher.uid);
          if (!userDoc && !usersLoadedFull) {
            const fetched = await db.getDoc('users', teacher.uid, idToken).catch(() => null);
            if (fetched) {
              indexUserDoc(teacher.uid, fetched);
              userDoc = usersByUid.get(teacher.uid);
            }
          }
          if (userDoc) {
            if (teacher.fromAssignment) {
              return isUserTeacherStatusActive(userDoc);
            }
            return isAccountEligible(userDoc) && cleanStr(userDoc.teacherStatus).toLowerCase() !== 'revoked';
          }
          const uRec = teacher.email ? usersByEmail.get(teacher.email) : undefined;
          return !uRec?.revoked;
        };

        // 2. Evaluate all candidate Teachers (7:30 AM PKT morning summary + first-valid-class-only T-30m + combined)
        for (const teacher of teachersByUid.values()) {
          const teacherEval = evaluateTeacherScheduleAlertWindows({
            teacherUid: teacher.uid,
            teacherEmail: teacher.email,
            teacherAssignments: activeAssignments.filter((a) => a.teacherUid === teacher.uid),
            schedules,
            overridesByClassKey,
            calendarContext: {
              settings: calendarBundle.settings,
              entries: calendarBundle.entries,
            },
            sectionScopeByClassKey,
            nowMs,
          });

          if (!teacherEval.hasClassesToday) {
            teacherDetails.push({
              teacherUid: teacher.uid,
              activeCount: 0,
              morningAction: 'no_classes',
              pre30Triggered: 0,
              pre30AlreadySent: 0,
            });
            continue;
          }

          const tDetail: SchedulerTickSummary['teacherDetails'][number] = {
            teacherUid: teacher.uid,
            activeCount: teacherEval.activeCount,
            morningAction: 'not_due',
            pre30Triggered: 0,
            pre30AlreadySent: 0,
          };

          const safeTeacherUid = safeIdSegment(teacher.uid);
          const teacherRecipients = () => [{ uid: teacher.uid, email: teacher.email || undefined, role: 'teacher' }];
          const pendingJobsForTeacher: SchedulerDispatchJob[] = [];

          const shouldRunTeacherCombined =
            Boolean(
              teacherEval.combinedJobKey &&
                teacherEval.combinedPayload &&
                teacherEval.morningJobKey &&
                teacherEval.firstActiveClass
            ) &&
            !isSeparateCompanionAlreadySent(teacherEval.morningJobKey, teacherEval.combinedJobKey) &&
            !isSeparateCompanionAlreadySent(
              teacherEval.firstActiveClass?.pre30JobKey,
              teacherEval.combinedJobKey
            ) &&
            (teacherEval.combinedWindowActive || hasResumableSameDayJob(teacherEval.combinedJobKey));

          if (shouldRunTeacherCombined) {
            const firstClass = teacherEval.firstActiveClass!;
            const claimDocs = [
              {
                key: teacherEval.combinedJobKey!,
                doc: {
                  jobType: 'teacher_morning_and_pre_30m_combined',
                  teacherUid: teacher.uid,
                  classId: firstClass.sectionLabel,
                  classKey: firstClass.classKey,
                  dateString: teacherEval.dateString,
                  entryId: firstClass.occurrence.entryId,
                  activeCount: teacherEval.activeCount,
                },
              },
              {
                key: teacherEval.morningJobKey!,
                doc: {
                  jobType: 'teacher_morning_summary',
                  teacherUid: teacher.uid,
                  dateString: teacherEval.dateString,
                  activeCount: teacherEval.activeCount,
                  coveredByCombinedKey: teacherEval.combinedJobKey!,
                },
              },
              {
                key: firstClass.pre30JobKey,
                doc: {
                  jobType: 'teacher_pre_30m_class',
                  teacherUid: teacher.uid,
                  classId: firstClass.sectionLabel,
                  classKey: firstClass.classKey,
                  dateString: teacherEval.dateString,
                  entryId: firstClass.occurrence.entryId,
                  coveredByCombinedKey: teacherEval.combinedJobKey!,
                },
              },
            ];
            if (isJobAlreadyTerminallySent(claimDocs)) {
              skippedAlreadySent += 1;
              tDetail.combinedAction = 'already_sent';
              tDetail.morningAction = 'already_sent';
              tDetail.pre30AlreadySent += 1;
            } else {
              pendingJobsForTeacher.push({
                kind: 'teacher_combined',
                primaryKey: teacherEval.combinedJobKey!,
                claimDocs,
                dateString: teacherEval.dateString,
                sectionLabel: firstClass.sectionLabel,
                classKey: firstClass.classKey,
                teacherUid: teacher.uid,
                docIdPrefix: `teacher_sched_combined_${safeTeacherUid}_${teacherEval.dateString}_${safeIdSegment(firstClass.occurrence.entryId)}_${timeStringToMinutes(firstClass.occurrence.startTime)}`,
                eventType: 'teacher_schedule_morning_and_pre30_combined',
                title: teacherEval.combinedPayload!.title,
                body: teacherEval.combinedPayload!.body,
                url: teacherEval.combinedPayload!.url,
                actionTab: 'today-classes',
                subjectId: firstClass.occurrence.subjectId || null,
                subjectName: firstClass.occurrence.subjectName,
                subjectCode: firstClass.occurrence.subjectCode || firstClass.occurrence.code || null,
                extraFields: {
                  occurrenceDate: teacherEval.dateString,
                  displayTime: firstClass.occurrence.startTime,
                  room: firstClass.occurrence.room || null,
                  entryId: firstClass.occurrence.entryId,
                  classCount: teacherEval.activeCount,
                },
                getRecipients: teacherRecipients,
                onStatusUpdate: (st) => {
                  tDetail.combinedAction = st;
                  if (st === 'sent') {
                    tDetail.morningAction = 'covered_by_combined';
                  } else {
                    tDetail.morningAction = st;
                    if (st === 'already_sent') tDetail.pre30AlreadySent += 1;
                  }
                },
              });
            }
          } else {
            if (
              teacherEval.morningJobKey &&
              teacherEval.morningPayload &&
              (teacherEval.morningWindowActive || hasResumableSameDayJob(teacherEval.morningJobKey))
            ) {
              const claimDocs = [
                {
                  key: teacherEval.morningJobKey,
                  doc: {
                    jobType: 'teacher_morning_summary',
                    teacherUid: teacher.uid,
                    dateString: teacherEval.dateString,
                    activeCount: teacherEval.activeCount,
                  },
                },
              ];
              if (isJobAlreadyTerminallySent(claimDocs)) {
                skippedAlreadySent += 1;
                tDetail.morningAction = 'already_sent';
              } else {
                pendingJobsForTeacher.push({
                  kind: 'teacher_morning',
                  primaryKey: teacherEval.morningJobKey,
                  claimDocs,
                  dateString: teacherEval.dateString,
                  sectionLabel: teacherEval.firstActiveClass?.sectionLabel || '',
                  classKey: teacherEval.firstActiveClass?.classKey || '',
                  teacherUid: teacher.uid,
                  docIdPrefix: `teacher_sched_morning_${safeTeacherUid}_${teacherEval.dateString}`,
                  eventType: 'teacher_schedule_morning_summary',
                  title: teacherEval.morningPayload.title,
                  body: teacherEval.morningPayload.body,
                  url: teacherEval.morningPayload.url,
                  actionTab: 'today-classes',
                  subjectName: teacherEval.firstActiveClass?.occurrence.subjectName || null,
                  subjectCode:
                    teacherEval.firstActiveClass?.occurrence.subjectCode ||
                    teacherEval.firstActiveClass?.occurrence.code ||
                    null,
                  extraFields: {
                    occurrenceDate: teacherEval.dateString,
                    displayTime: teacherEval.firstActiveClass?.occurrence.startTime || null,
                    room: teacherEval.firstActiveClass?.occurrence.room || null,
                    classCount: teacherEval.activeCount,
                  },
                  getRecipients: teacherRecipients,
                  onStatusUpdate: (st) => {
                    tDetail.morningAction = st;
                  },
                });
              }
            }

            // First valid class T-30m (plus resumable same-day first-class pre30 job if persisted pending/failed)
            const teacherPre30Candidates = [...teacherEval.duePre30Classes];
            if (
              teacherPre30Candidates.length === 0 &&
              teacherEval.firstActiveClass &&
              hasResumableSameDayJob(teacherEval.firstActiveClass.pre30JobKey)
            ) {
              teacherPre30Candidates.push(teacherEval.firstActiveClass);
            }

            for (const dueClass of teacherPre30Candidates) {
              const claimDocs = [
                {
                  key: dueClass.pre30JobKey,
                  doc: {
                    jobType: 'teacher_pre_30m_class',
                    teacherUid: teacher.uid,
                    classId: dueClass.sectionLabel,
                    classKey: dueClass.classKey,
                    dateString: teacherEval.dateString,
                    entryId: dueClass.occurrence.entryId,
                  },
                },
              ];
              if (isJobAlreadyTerminallySent(claimDocs)) {
                skippedAlreadySent += 1;
                tDetail.pre30AlreadySent += 1;
              } else {
                pendingJobsForTeacher.push({
                  kind: 'teacher_pre30',
                  primaryKey: dueClass.pre30JobKey,
                  claimDocs,
                  dateString: teacherEval.dateString,
                  sectionLabel: dueClass.sectionLabel,
                  classKey: dueClass.classKey,
                  teacherUid: teacher.uid,
                  docIdPrefix: `teacher_sched_pre30_${safeTeacherUid}_${dueClass.classKey}_${teacherEval.dateString}_${safeIdSegment(dueClass.occurrence.entryId)}_${timeStringToMinutes(dueClass.occurrence.startTime)}`,
                  eventType: 'teacher_class_reminder_30m',
                  title: dueClass.pre30Payload.title,
                  body: dueClass.pre30Payload.body,
                  url: dueClass.pre30Payload.url,
                  actionTab: 'today-classes',
                  subjectId: dueClass.occurrence.subjectId || null,
                  subjectName: dueClass.occurrence.subjectName,
                  subjectCode: dueClass.occurrence.subjectCode || dueClass.occurrence.code || null,
                  extraFields: {
                    occurrenceDate: teacherEval.dateString,
                    displayTime: dueClass.occurrence.startTime,
                    room: dueClass.occurrence.room || null,
                    entryId: dueClass.occurrence.entryId,
                  },
                  getRecipients: teacherRecipients,
                  onStatusUpdate: (st) => {
                    if (st === 'sent') tDetail.pre30Triggered += 1;
                    if (st === 'already_sent') tDetail.pre30AlreadySent += 1;
                  },
                });
              }
            }
          }

          // Verify teacher's authoritative Firestore user status ONLY when an unsent job is due
          if (pendingJobsForTeacher.length > 0) {
            const eligible = await verifyTeacherEligibleForDispatch(teacher);
            if (!eligible) {
              continue;
            }
            candidateJobs.push(...pendingJobsForTeacher);
          }

          teacherDetails.push(tDetail);
        }
      }

      // 3. Execute bounded batch of due jobs within the 20s budget (no detached background promises)
      let morningAlertsTriggered = 0;
      let pre30AlertsTriggered = 0;
      let combinedAlertsTriggered = 0;
      let teacherMorningAlertsTriggered = 0;
      let teacherPre30AlertsTriggered = 0;
      let teacherCombinedAlertsTriggered = 0;

      let jobsClaimed = 0;
      let jobsCompleted = 0;
      let jobsDeferred = 0;
      let jobsRetried = 0;
      let pendingCount = 0;
      let batchStoppedByBudget = false;
      let devicesProcessedThisTick = 0;

      let pushAcceptedByService = 0;
      let pushFailed = 0;
      let pushRemoved = 0;
      let pushSkippedDuplicate = 0;

      for (const job of candidateJobs) {
        const budgetExhausted =
          Date.now() >= deadlineWallMs ||
          jobsClaimed >= maxJobsPerTick ||
          devicesProcessedThisTick >= maxDevicesPerTick;

        if (budgetExhausted) {
          const isStillPending = await persistDeferredPendingJob(job.claimDocs, nowMs, idToken);
          if (isStillPending) {
            batchStoppedByBudget = true;
            jobsDeferred += 1;
            pendingCount += 1;
            job.onStatusUpdate('pending_next_tick');
          } else {
            skippedAlreadySent += 1;
            job.onStatusUpdate('already_sent');
          }
          continue;
        }

        currentStage = 'firestore_claim_transaction';
        currentCollection = 'notificationSchedulerLog';
        currentOperation = 'runTransaction';
        const claimRes = await claimOrLeaseSchedulerJob({
          claimDocs: job.claimDocs,
          nowMs,
          leaseOwnerId: tickRunId,
          idToken,
        });

        if (!claimRes.claimed) {
          if (claimRes.reason === 'retry_backoff') {
            pendingCount += 1;
            job.onStatusUpdate('retry_backoff');
          } else if (claimRes.reason === 'already_processing') {
            skippedAlreadySent += 1;
            job.onStatusUpdate('already_processing');
          } else if (claimRes.reason === 'expired') {
            jobsExpired += 1;
            job.onStatusUpdate('expired');
          } else {
            skippedAlreadySent += 1;
            job.onStatusUpdate('already_sent');
          }
          continue;
        }

        jobsClaimed += 1;
        if (claimRes.isRetry || claimRes.isLeaseReclaim) {
          jobsRetried += 1;
        }

        currentStage = 'notification_dispatch';
        currentCollection = 'notifications';
        currentOperation = 'fanOutNotificationsAndPush';
        const recipients = job.getRecipients();
        const remainingDeviceBudget = Math.max(1, maxDevicesPerTick - devicesProcessedThisTick);

        const delivery =
          recipients.length > 0
            ? await fanOutNotificationsAndPush({
                db,
                idToken,
                docIdPrefix: job.docIdPrefix,
                recipients,
                category: 'scheduleReminders',
                eventType: job.eventType,
                title: job.title,
                body: job.body,
                url: job.url,
                eventId: job.primaryKey,
                nowMs,
                actionTab: job.actionTab,
                classId: job.classId || null,
                sectionId: job.sectionId || null,
                assignedClass: job.sectionLabel || null,
                subjectId: job.subjectId || null,
                subjectName: job.subjectName || null,
                subjectCode: job.subjectCode || null,
                usersByUid,
                extraFields: job.extraFields,
                maxDevices: remainingDeviceBudget,
                deadlineMs: deadlineWallMs,
                concurrency: pushConcurrency,
                sendNotificationFn: options.sendNotificationFn,
              })
            : {
                recipientCount: 0,
                inAppSent: 0,
                inAppSkippedDuplicate: 0,
                inAppFailed: 0,
                pushSent: 0,
                pushAcceptedByService: 0,
                pushRemoved: 0,
                pushFailed: 0,
                pushSkippedDuplicate: 0,
                deviceAttemptedCount: 0,
                remainingDeviceCount: 0,
                stoppedEarly: false,
                deliveryNote: '',
              };

        devicesProcessedThisTick += delivery.deviceAttemptedCount;
        pushAcceptedByService += delivery.pushAcceptedByService;
        pushFailed += delivery.pushFailed;
        pushRemoved += delivery.pushRemoved;
        pushSkippedDuplicate += delivery.pushSkippedDuplicate;

        if (delivery.stoppedEarly || delivery.remainingDeviceCount > 0) {
          batchStoppedByBudget = true;
          jobsDeferred += 1;
          pendingCount += 1;
          currentStage = 'firestore_finalize_job';
          currentCollection = 'notificationSchedulerLog';
          await finalizeSchedulerJobOutcome({
            claimDocs: job.claimDocs,
            status: 'pending',
            nowMs,
            idToken,
            extra: {
              recipientCount: recipients.length,
              inAppSent: delivery.inAppSent,
              pushAcceptedByService: delivery.pushAcceptedByService,
              pushFailed: delivery.pushFailed,
              pushRemoved: delivery.pushRemoved,
              pendingDeviceCount: delivery.remainingDeviceCount,
            },
          });
          job.onStatusUpdate('partial_pending');
          continue;
        }

        if (delivery.pushFailed > 0) {
          const nextRetryCount = claimRes.prevRetryCount + 1;
          if (nextRetryCount >= maxRetryAttempts) {
            jobsExpired += 1;
            await finalizeSchedulerJobOutcome({
              claimDocs: job.claimDocs,
              status: 'expired',
              nowMs,
              idToken,
              extra: {
                recipientCount: recipients.length,
                retryCount: nextRetryCount,
                pushAcceptedByService: delivery.pushAcceptedByService,
                pushFailed: delivery.pushFailed,
                pushRemoved: delivery.pushRemoved,
                expiredReason: 'MAX_RETRIES_EXCEEDED',
              },
            });
            job.onStatusUpdate('expired');
          } else {
            const backoffMs = retryBaseDelayMs * Math.pow(2, nextRetryCount - 1);
            pendingCount += 1;
            await finalizeSchedulerJobOutcome({
              claimDocs: job.claimDocs,
              status: 'failed',
              nowMs,
              idToken,
              extra: {
                recipientCount: recipients.length,
                retryCount: nextRetryCount,
                nextRetryAtMs: nowMs + backoffMs,
                pushAcceptedByService: delivery.pushAcceptedByService,
                pushFailed: delivery.pushFailed,
                pushRemoved: delivery.pushRemoved,
                pendingDeviceCount: delivery.pushFailed,
              },
            });
            job.onStatusUpdate('retry_scheduled');
          }
          continue;
        }

        // All eligible recipients/devices processed cleanly (accepted_by_push_service)
        currentStage = 'firestore_finalize_job';
        currentCollection = 'notificationSchedulerLog';
        await finalizeSchedulerJobOutcome({
          claimDocs: job.claimDocs,
          status: 'accepted_by_push_service',
          nowMs,
          idToken,
          extra: {
            recipientCount: recipients.length,
            inAppSent: delivery.inAppSent,
            pushAcceptedByService: delivery.pushAcceptedByService,
            pushRemoved: delivery.pushRemoved,
            pushFailed: 0,
            pendingDeviceCount: 0,
          },
        });

        jobsCompleted += 1;
        job.onStatusUpdate('sent');
        if (job.kind === 'section_combined') combinedAlertsTriggered += 1;
        if (job.kind === 'section_morning') morningAlertsTriggered += 1;
        if (job.kind === 'section_pre30') pre30AlertsTriggered += 1;
        if (job.kind === 'teacher_combined') teacherCombinedAlertsTriggered += 1;
        if (job.kind === 'teacher_morning') teacherMorningAlertsTriggered += 1;
        if (job.kind === 'teacher_pre30') teacherPre30AlertsTriggered += 1;
      }

      const processingDurationMs = Math.max(0, Date.now() - wallStartMs);
      const hasMoreWork = pendingCount > 0 || batchStoppedByBudget;
      const tickStatus: SchedulerHealthSnapshot['lastSchedulerTickStatus'] = hasMoreWork
        ? 'partial_backlog'
        : 'ok';

      healthSnapshot = {
        ...getHealthSnapshot(),
        lastSuccessfulSchedulerTickAt: new Date(nowMs).toISOString(),
        lastSchedulerTickStatus: tickStatus,
        pendingSchedulerWorkCount: pendingCount,
        lastSchedulerProcessingDurationMs: processingDurationMs,
        lastSchedulerErrorStage: null,
        lastSchedulerErrorCode: null,
        lastSchedulerCorrelationId: correlationId,
      };

      // Persist aggregate non-sensitive scheduler runtime snapshot for multi-instance health visibility.
      // On quiet idle ticks in production, throttle redundant writes to preserve Firestore daily write quota.
      const hadActivityOrStatusChange =
        lastRuntimeStatePersistMs === 0 ||
        jobsClaimed > 0 ||
        jobsCompleted > 0 ||
        jobsDeferred > 0 ||
        jobsRetried > 0 ||
        jobsExpired > 0 ||
        lastPersistedTickStatus !== tickStatus ||
        lastPersistedPendingCount !== pendingCount ||
        runtimeStateWriteIntervalMs === 0 ||
        wallStartMs - lastRuntimeStatePersistMs >= runtimeStateWriteIntervalMs;

      if (hadActivityOrStatusChange) {
        currentStage = 'firestore_runtime_state';
        currentCollection = 'notificationSchedulerState';
        currentOperation = 'setDoc';
        await db
          .setDoc(
            'notificationSchedulerState',
            'runtime',
            {
              id: 'runtime',
              schedulerMode: 'external_cron_job',
              lastSuccessfulSchedulerTickAt: healthSnapshot.lastSuccessfulSchedulerTickAt,
              lastSchedulerTickStatus: tickStatus,
              pendingSchedulerWorkCount: pendingCount,
              lastSchedulerProcessingDurationMs: processingDurationMs,
              lastTickDateString: karachi.dateString,
              lastTickKarachiTime: karachi.time,
              updatedAt: nowIso,
            },
            idToken
          )
          .then(() => {
            lastRuntimeStatePersistMs = wallStartMs;
            lastPersistedTickStatus = tickStatus;
            lastPersistedPendingCount = pendingCount;
          })
          .catch((stateErr: any) => {
            const safeStateErr = sanitizeSchedulerError(stateErr, [
              cleanStr(options.cronSecret),
            ]);
            emitStructuredLog(
              'scheduler_runtime_state_write_warning',
              {
                correlationId,
                tickRunId,
                stage: 'firestore_runtime_state',
                operationName: 'setDoc',
                collection: 'notificationSchedulerState',
                errorCode: safeStateErr.code,
                firebaseErrorCode: safeStateErr.firebaseErrorCode,
                rawErrorCode: safeStateErr.rawErrorCode,
                retryable: safeStateErr.retryable,
                errorMessage: safeStateErr.message,
                runtime: safeRuntimeDiagnostics,
              },
              'warn'
            );
          });
      }

      const readMetrics = metricsHandle.getMetrics();
      const readBudget = recordBudgetAndEmitWarnings(
        karachi.dateString,
        readMetrics,
        correlationId,
        tickRunId,
        jobsClaimed === 0 && jobsCompleted === 0
      );

      emitStructuredLog('scheduler_tick_complete', {
        correlationId,
        tickRunId,
        planQueueUsed: false,
        dateString: karachi.dateString,
        karachiTime: karachi.time,
        processingDurationMs,
        status: tickStatus,
        evaluatedSections: schedules.length,
        evaluatedTeachers: teachersByUid.size,
        morningAlertsTriggered,
        pre30AlertsTriggered,
        combinedAlertsTriggered,
        teacherMorningAlertsTriggered,
        teacherPre30AlertsTriggered,
        teacherCombinedAlertsTriggered,
        jobsClaimed,
        jobsCompleted,
        jobsDeferred,
        jobsRetried,
        jobsExpired,
        skippedNoClasses,
        skippedAlreadySent,
        pushAcceptedByService,
        pushFailed,
        pushRemoved,
        pushSkippedDuplicate,
        hasMoreWork,
        pendingCount,
        batchStoppedByBudget,
        readMetrics: {
          queryCount: readMetrics.queryCount,
          docLookupCount: readMetrics.docLookupCount,
          documentsReturned: readMetrics.documentsReturned,
          emptyQueryCount: readMetrics.emptyQueryCount,
          transactionsExecuted: readMetrics.transactionsExecuted,
          estimatedBilledReads: readMetrics.estimatedBilledReads,
          estimated: true,
        },
      });

      const detailsTruncated =
        details.length > MAX_RESPONSE_DETAIL_ITEMS || teacherDetails.length > MAX_RESPONSE_DETAIL_ITEMS;

      return {
        success: true,
        planQueueUsed: false,
        dateString: karachi.dateString,
        karachiTime: karachi.time,
        processingDurationMs,
        hasMoreWork,
        pendingCount,
        batchStoppedByBudget,
        jobsClaimed,
        jobsCompleted,
        jobsDeferred,
        jobsRetried,
        jobsExpired,
        pushAcceptedByService,
        pushFailed,
        pushRemoved,
        pushSkippedDuplicate,
        evaluatedSections: schedules.length,
        morningAlertsTriggered,
        pre30AlertsTriggered,
        combinedAlertsTriggered,
        skippedNoClasses,
        skippedAlreadySent,
        evaluatedTeachers: teachersByUid.size,
        teacherMorningAlertsTriggered,
        teacherPre30AlertsTriggered,
        teacherCombinedAlertsTriggered,
        ...(detailsTruncated ? { detailsTruncated: true } : {}),
        details: details.slice(0, MAX_RESPONSE_DETAIL_ITEMS),
        teacherDetails: teacherDetails.slice(0, MAX_RESPONSE_DETAIL_ITEMS),
        readMetrics,
        readBudget,
      };
    } catch (err: any) {
      const processingDurationMs = Math.max(0, Date.now() - wallStartMs);
      const safeErr = sanitizeSchedulerError(err, [cleanStr(options.cronSecret)]);
      healthSnapshot = {
        ...getHealthSnapshot(),
        lastSchedulerTickStatus: 'error',
        lastSchedulerProcessingDurationMs: processingDurationMs,
        lastSchedulerErrorStage: currentStage,
        lastSchedulerErrorCode: safeErr.code,
        lastSchedulerCorrelationId: correlationId,
      };
      emitStructuredLog(
        'scheduler_tick_error',
        {
          correlationId,
          tickRunId,
          stage: currentStage,
          ...(currentOperation ? { operationName: currentOperation } : {}),
          ...(currentCollection ? { collection: currentCollection } : {}),
          dateString: karachi.dateString,
          karachiTime: karachi.time,
          processingDurationMs,
          errorName: safeErr.name,
          errorCode: safeErr.code,
          firebaseErrorCode: safeErr.firebaseErrorCode,
          rawErrorCode: safeErr.rawErrorCode,
          errorMessage: safeErr.message,
          retryable: safeErr.retryable,
          isPermissionOrAuthError: safeErr.isPermissionOrAuthError,
          isMissingIndexError: safeErr.isMissingIndexError,
          isQuotaOrRateLimitError: safeErr.isQuotaOrRateLimitError,
          runtime: safeRuntimeDiagnostics,
        },
        'error'
      );
      const wrapped = err instanceof Error ? err : new Error(safeErr.message);
      (wrapped as any).__schedulerDiagnostic = {
        correlationId,
        stage: currentStage,
        errorCode: safeErr.code,
        operationName: currentOperation,
        logged: true,
      };
      throw wrapped;
    }
  }

  const router: Router = express.Router();

  // 1. Sync published timetable metadata for background schedule notifications
  router.post('/sync-schedule', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      const roles = normalizeRoleList(userDoc);
      const isAdmin = await isCallerMasterAdmin(caller);
      const isCR = (Boolean(userDoc?.isCR) || cleanStr(userDoc?.crStatus).toLowerCase() === 'active' || roles.includes('cr')) &&
        cleanStr(userDoc?.crStatus).toLowerCase() !== 'revoked';
      const isGR = (Boolean(userDoc?.isGR) || cleanStr(userDoc?.grStatus).toLowerCase() === 'active' || roles.includes('gr')) &&
        cleanStr(userDoc?.grStatus).toLowerCase() !== 'revoked';
      const isTeacher = roles.includes('teacher') && cleanStr(userDoc?.teacherStatus).toLowerCase() !== 'revoked';

      if (!isAdmin && !isCR && !isGR && !isTeacher) {
        res.status(403).json({
          error: 'Only CR, GR, Teacher, or Master Admin can sync schedule alert configs.',
          code: 'FORBIDDEN',
        });
        return;
      }

      const exceptionDate = cleanStr(req.body?.exceptionDate);
      const rawSchedule = req.body?.schedule;
      const classId = cleanStr(rawSchedule?.classId);
      if (!classId || (!exceptionDate && !Array.isArray(rawSchedule?.items))) {
        res.status(400).json({ error: 'Valid schedule with classId and items is required.' });
        return;
      }

      // Enforce strict section scope for CR/GR callers (Teachers & Master Admin may sync published schedules)
      if (!isAdmin && !isTeacher) {
        const [crAssignments, grAssignments] = await Promise.all([
          typeof db.queryDocs === 'function'
            ? db
                .queryDocs(
                  'crAssignments',
                  [{ field: 'uid', op: 'EQUAL', value: caller.uid }],
                  caller.idToken,
                  50
                )
                .catch(() => [])
            : db.listDocs('crAssignments', caller.idToken, 300).catch(() => []),
          typeof db.queryDocs === 'function'
            ? db
                .queryDocs(
                  'grAssignments',
                  [{ field: 'uid', op: 'EQUAL', value: caller.uid }],
                  caller.idToken,
                  50
                )
                .catch(() => [])
            : db.listDocs('grAssignments', caller.idToken, 300).catch(() => []),
        ]);
        const callerContexts: Array<{
          assignedClass?: string;
          className?: string;
          sectionName?: string;
          sectionId?: string;
        }> = [];
        if (cleanStr(userDoc?.assignedClass) || cleanStr(userDoc?.sectionId)) {
          callerContexts.push({
            assignedClass: cleanStr(userDoc?.assignedClass),
            className: cleanStr(userDoc?.className),
            sectionName: cleanStr(userDoc?.sectionName),
            sectionId: cleanStr(userDoc?.sectionId),
          });
        }
        for (const doc of [...crAssignments, ...grAssignments]) {
          const d = doc.data || {};
          if (cleanStr(d.status || 'active').toLowerCase() !== 'active') continue;
          const uidMatches = cleanStr(d.studentUid || d.uid) === caller.uid;
          const emailMatches =
            Boolean(caller.email) &&
            cleanStr(d.studentEmail || d.email).toLowerCase() === caller.email.toLowerCase();
          if (uidMatches || emailMatches) {
            callerContexts.push({
              assignedClass: cleanStr(d.assignedClass),
              className: cleanStr(d.className),
              sectionName: cleanStr(d.sectionName),
              sectionId: cleanStr(d.sectionId),
            });
          }
        }
        const matchesOwnSection = callerContexts.some(
          (ctx) =>
            (ctx.assignedClass || ctx.sectionId || (ctx.className && ctx.sectionName)) &&
            doClassSectionLabelsMatch(classId, ctx)
        );
        if (!matchesOwnSection) {
          res.status(403).json({
            error: 'Representatives can only sync schedule alert configs for their own assigned class section.',
            code: 'SECTION_SCOPE_MISMATCH',
          });
          return;
        }
      }

      const classKey = cleanScheduleClassKey(classId);
      if (req.body.checkConflicts === true) {
        if (!db.queryDocs || (!isAdmin && isTeacher) || rawSchedule.items?.length > 100 || !Array.isArray(rawSchedule.items)) {
          res.status(400).json({ error: 'Unable to check this timetable.' });
          return;
        }
        const query = async (collection: string, field: string, values: string[]) => {
          const ids = [...new Set(values.filter(Boolean))];
          const docs = [];
          for (let i = 0; i < ids.length; i += 30) {
            const batch = await db.queryDocs!(collection, [{ field, op: 'IN', value: ids.slice(i, i + 30) }], caller.idToken, 500);
            if (batch.length >= 500) throw new Error('Incomplete timetable check');
            docs.push(...batch);
          }
          return docs;
        };
        const items: RecurringSchedule['items'] = rawSchedule.items;
        const own = normalizeActiveTeacherAssignmentDocs(await query('subjectTeacherAssignments', 'subjectId',
          items.map(i => cleanStr(i.subjectId)))).filter(a => doClassSectionLabelsMatch(classId, a));
        const other = normalizeActiveTeacherAssignmentDocs(await query('subjectTeacherAssignments', 'teacherUid',
          own.map(a => a.teacherUid))).filter(a => !doClassSectionLabelsMatch(classId, a));
        const unresolved = items.filter(i => i.teacherUid && !own.some(a => a.subjectId === i.subjectId));
        if (unresolved.length) {
          res.status(409).json({ error: 'Verify active teacher assignments before publishing.' });
          return;
        }
        const schedules = await query('schedules', 'sectionId', other.map(a => cleanStr(a.sectionId)));
        const missingLabels = other.filter(a => a.assignedClass && !schedules.some(d =>
          cleanScheduleClassKey(d.data.classId) === cleanScheduleClassKey(a.assignedClass!)));
        schedules.push(...await query('schedules', 'classId', missingLabels.map(a => cleanStr(a.assignedClass))));
        if (other.some(a => !a.assignedClass && !schedules.some(d => d.data.sectionId && d.data.sectionId === a.sectionId))) {
          res.status(409).json({ error: 'Incomplete section assignment.' });
          return;
        }
        // Include missing canonical documents so two first-time publications cannot race.
        const guards = [...new Set([
          ...other.filter(a => a.assignedClass).map(a => 'schedule_' + cleanScheduleClassKey(a.assignedClass!)),
          ...schedules.map(s => s.id),
        ])].map(id => {
          const match = schedules.find(s => s.id === id);
          return { id, version: match ? cleanStr(match.data.updatedAt || match.data.publishedAt) : null };
        });
        const overlaps = (i: typeof items[number], slot: typeof items[number]) =>
          cleanStr(slot.day).slice(0,3).toLowerCase() === cleanStr(i.day).slice(0,3).toLowerCase() &&
          timeStringToMinutes(slot.startTime) < timeStringToMinutes(i.endTime) &&
          timeStringToMinutes(i.startTime) < timeStringToMinutes(slot.endTime);
        const conflicts = items.filter(i => items.some(slot => slot !== i && overlaps(i, slot)) || schedules.some(({ data }) =>
          data.status === 'published' && cleanScheduleClassKey(data.classId) !== classKey &&
          !(data.endDate && rawSchedule.startDate && data.endDate < rawSchedule.startDate) &&
          !(data.startDate && rawSchedule.endDate && rawSchedule.endDate < data.startDate) &&
          Array.isArray(data.items) && data.items.some((slot: typeof i) =>
            overlaps(i, slot) &&
            other.some(a => doClassSectionLabelsMatch(data.classId, a, { sectionId: data.sectionId }) && a.subjectId === slot.subjectId &&
              own.some(b => b.subjectId === i.subjectId && b.teacherUid === a.teacherUid))
          ))).map(i => i.id);
        res.json(conflicts.length ? { success: true, conflicts } : { success: true, conflicts, guards });
        return;
      }
      // CR overrides are already persisted. Re-read the authoritative occurrence;
      // never replace a published timetable with the partial override payload.
      if (exceptionDate) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(exceptionDate)) {
          res.status(400).json({ error: 'Invalid exception date.' });
          return;
        }
        const result = enablePlanQueue || cachedPlanMeta?.meta
          ? await regeneratePlansForScheduleException({ classId, notifyChanges: true, occurrenceDate: exceptionDate, idToken: caller.idToken })
          : { plansUpdated: 0 };
        res.json({ success: true, ...result });
        return;
      }
      const scheduleRecord: RecurringSchedule = {
        id: cleanStr(rawSchedule.id) || `schedule_${classKey}`,
        classId,
        status: rawSchedule.status === 'draft' ? 'draft' : 'published',
        semester: cleanStr(rawSchedule.semester) || undefined,
        startDate: cleanStr(rawSchedule.startDate) || undefined,
        endDate: cleanStr(rawSchedule.endDate) || undefined,
        items: rawSchedule.items,
      };

      if (scheduleRecord.status === 'published') {
        mirroredSchedulesByClassKey.set(classKey, scheduleRecord);
      } else {
        mirroredSchedulesByClassKey.delete(classKey);
      }
      cachedConfigDocs = null;

      await db
        .setDoc(
          'scheduleNotificationConfigs',
          classKey,
          {
            id: classKey,
            scheduleId: scheduleRecord.id,
            classId: scheduleRecord.classId,
            status: scheduleRecord.status,
            semester: scheduleRecord.semester || null,
            startDate: scheduleRecord.startDate || null,
            endDate: scheduleRecord.endDate || null,
            items: scheduleRecord.items,
            updatedByUid: caller.uid,
            updatedAt: new Date(getNow()).toISOString(),
          },
          caller.idToken
        );

      let plansUpdated = 0;
      if (enablePlanQueue || cachedPlanMeta?.meta) {
        const regen = await regeneratePlansForSection({
          schedule: scheduleRecord,
          notifyChanges: true,
          idToken: caller.idToken,
        });
        plansUpdated = regen.plansUpdated;
      }

      res.json({ success: true, classKey, plansUpdated });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'scheduleNotifications.syncSchedule',
        fallbackStatus: 500,
        fallbackCode: 'SYNC_SCHEDULE_FAILED',
        fallbackMessage: 'Failed to sync schedule alert config.',
      });
    }
  });

  // 2. Student / CR / GR read-only PKT schedule alert status evaluation
  // Authoritative scheduled push delivery is executed strictly by POST /api/notifications/scheduler/tick.
  router.post('/student-sync', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const nowMs = getNow();
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      const userStatus = cleanStr(userDoc?.status || 'active').toLowerCase();
      if (userDoc && (userStatus === 'suspended' || userStatus === 'deleted' || userDoc.isDeleted === true)) {
        res.status(403).json({
          error: 'Suspended or inactive accounts cannot query class schedule alerts.',
          code: 'ACCOUNT_SUSPENDED',
        });
        return;
      }

      const roles = normalizeRoleList(userDoc);
      const isAdmin = await isCallerMasterAdmin(caller);
      const isActiveTeacher =
        roles.includes('teacher') && cleanStr(userDoc?.teacherStatus).toLowerCase() !== 'revoked';

      const requestedAssignedClass = cleanStr(req.body?.classId || req.body?.assignedClass);
      const requestedSectionId = cleanStr(req.body?.sectionId);

      // Authoritatively prevent cross-section schedule metadata leakage for non-admin/non-teacher callers
      if (!isAdmin && !isActiveTeacher && (requestedAssignedClass || requestedSectionId)) {
        const callerSectionContexts: Array<{
          assignedClass?: string;
          className?: string;
          sectionName?: string;
          sectionId?: string;
        }> = [];
        if (cleanStr(userDoc?.assignedClass) || cleanStr(userDoc?.sectionId)) {
          callerSectionContexts.push({
            assignedClass: cleanStr(userDoc?.assignedClass),
            className: cleanStr(userDoc?.className),
            sectionName: cleanStr(userDoc?.sectionName),
            sectionId: cleanStr(userDoc?.sectionId),
          });
        }
        if (callerSectionContexts.length === 0 && typeof db.queryDocs === 'function') {
          const enrollments = await db
            .queryDocs(
              'studentEnrollments',
              [{ field: 'studentUid', op: 'EQUAL', value: caller.uid }],
              caller.idToken,
              20
            )
            .catch(() => []);
          for (const enr of enrollments) {
            const d = enr.data || {};
            if (cleanStr(d.status || 'active').toLowerCase() !== 'active') continue;
            if (cleanStr(d.assignedClass) || cleanStr(d.sectionId)) {
              callerSectionContexts.push({
                assignedClass: cleanStr(d.assignedClass),
                className: cleanStr(d.className),
                sectionName: cleanStr(d.sectionName),
                sectionId: cleanStr(d.sectionId),
              });
            }
          }
        }
        if (callerSectionContexts.length > 0) {
          const classMatches =
            !requestedAssignedClass ||
            callerSectionContexts.some((ctx) => doClassSectionLabelsMatch(requestedAssignedClass, ctx));
          const sectionMatches =
            !requestedSectionId ||
            callerSectionContexts.every((ctx) => !ctx.sectionId) ||
            callerSectionContexts.some(
              (ctx) => ctx.sectionId && ctx.sectionId.toLowerCase() === requestedSectionId.toLowerCase()
            );
          if (!classMatches || !sectionMatches) {
            res.status(403).json({
              error: 'You can only check schedule alerts for your own assigned class section.',
              code: 'SECTION_SCOPE_MISMATCH',
            });
            return;
          }
        }
      }

      const assignedClass = cleanStr(requestedAssignedClass || userDoc?.assignedClass);
      const sectionId = cleanStr(requestedSectionId || userDoc?.sectionId);

      if (!assignedClass) {
        const k = getKarachiDateTime(new Date(nowMs));
        res.json({
          success: true,
          dateString: k.dateString,
          hasClassesToday: false,
          activeCount: 0,
          morningStatus: 'no_classes',
          pre30Status: 'no_classes',
          firstClassSummary: null,
          authoritativeScheduler: 'external_cron_job',
          pushDispatchedBySync: false,
        });
        return;
      }

      const classKey = cleanScheduleClassKey(assignedClass);
      const schedRaw = await db
        .getDoc('schedules', `schedule_${classKey}`, caller.idToken)
        .catch(() => null);

      const isExplicitDraft = Boolean(schedRaw && cleanStr(schedRaw.status).toLowerCase() === 'draft');
      const schedule: RecurringSchedule | null = isExplicitDraft
        ? null
        : schedRaw && Array.isArray(schedRaw.items)
          ? {
              id: `schedule_${classKey}`,
              classId: cleanStr(schedRaw.classId || assignedClass),
              status: 'published',
              semester: schedRaw.semester,
              startDate: schedRaw.startDate,
              endDate: schedRaw.endDate,
              items: schedRaw.items,
            }
          : mirroredSchedulesByClassKey.get(classKey) || null;

      if (schedule) {
        mirroredSchedulesByClassKey.set(classKey, schedule);
      } else if (isExplicitDraft) {
        mirroredSchedulesByClassKey.delete(classKey);
      }

      const karachi = getKarachiDateTime(new Date(nowMs));
      const [overrideDocs, exceptionDocs, sectionDocs, calendarBundle] = await Promise.all([
        typeof db.queryDocs === 'function'
          ? db
              .queryDocs(
                'scheduleOverrides',
                [{ field: 'date', op: 'EQUAL', value: karachi.dateString }],
                caller.idToken,
                200
              )
              .catch(() => listAllDocsPaginated(db, 'scheduleOverrides', caller.idToken))
          : listAllDocsPaginated(db, 'scheduleOverrides', caller.idToken),
        typeof db.queryDocs === 'function'
          ? db
              .queryDocs(
                'classScheduleExceptions',
                [{ field: 'occurrenceDate', op: 'EQUAL', value: karachi.dateString }],
                caller.idToken,
                200
              )
              .catch(() => listAllDocsPaginated(db, 'classScheduleExceptions', caller.idToken))
          : listAllDocsPaginated(db, 'classScheduleExceptions', caller.idToken),
        loadCachedOrFreshSectionDocsRoute(caller.idToken),
        loadCachedOrFreshCalendarBundleRoute(caller.idToken),
      ]);
      const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);
      const matchedSectionScope = sectionScopeByClassKey.get(classKey);
      const effectiveClassId = cleanStr(userDoc?.classId || matchedSectionScope?.classId) || null;
      const effectiveSectionId = sectionId || matchedSectionScope?.sectionId || null;

      const overrides = buildScheduleOverridesFromDocs({
        classId: schedule?.classId || assignedClass,
        dateString: karachi.dateString,
        overrideDocs,
        exceptionDocs,
      });

      const evalRes = evaluateSectionScheduleAlertWindows({
        schedule,
        overrides,
        calendarContext: {
          settings: calendarBundle.settings,
          entries: calendarBundle.entries,
          classId: effectiveClassId,
          className: cleanStr(userDoc?.className || matchedSectionScope?.className) || null,
          sectionId: effectiveSectionId,
          sectionName: cleanStr(userDoc?.sectionName || matchedSectionScope?.sectionName) || null,
          assignedClass: schedule?.classId || assignedClass,
        },
        nowMs,
      });

      if (!evalRes.hasClassesToday || !evalRes.firstActiveClass) {
        res.json({
          success: true,
          dateString: evalRes.dateString,
          hasClassesToday: false,
          activeCount: 0,
          morningStatus: evalRes.suppressedByCalendar ? 'calendar_suppressed' : 'no_classes',
          pre30Status: evalRes.suppressedByCalendar ? 'calendar_suppressed' : 'no_classes',
          pre30TriggerTime12h: null,
          firstClassSummary: null,
          authoritativeScheduler: 'external_cron_job',
          pushDispatchedBySync: false,
          ...(evalRes.suppressedByCalendar
            ? {
                suppressedByCalendar: true,
                calendarReason: evalRes.calendarDecision?.reasonCode || null,
                calendarMessage: evalRes.calendarDecision?.reasonMessage || null,
              }
            : {}),
        });
        return;
      }

      const safeUid = safeIdSegment(caller.uid);
      const combinedDocId = `sched_combined_${evalRes.classKey}_${evalRes.dateString}_${safeIdSegment(evalRes.firstActiveClass.entryId)}_${timeStringToMinutes(evalRes.firstActiveClass.startTime)}_${safeUid}`;
      const morningDocId = `sched_morning_${evalRes.classKey}_${evalRes.dateString}_${safeUid}`;
      const pre30DocId = `sched_pre30_${evalRes.classKey}_${evalRes.dateString}_${safeIdSegment(evalRes.firstActiveClass.entryId)}_${timeStringToMinutes(evalRes.firstActiveClass.startTime)}_${safeUid}`;

      const [existingCombined, existingMorning, existingPre30] = await Promise.all([
        db.getDoc('notifications', combinedDocId, caller.idToken).catch(() => null),
        db.getDoc('notifications', morningDocId, caller.idToken).catch(() => null),
        db.getDoc('notifications', pre30DocId, caller.idToken).catch(() => null),
      ]);

      const morningStatus: 'not_due' | 'scheduled_by_server' | 'already_sent' =
        existingCombined || existingMorning
          ? 'already_sent'
          : evalRes.combinedWindowActive || evalRes.morningWindowActive
            ? 'scheduled_by_server'
            : 'not_due';

      const pre30Status: 'not_due' | 'scheduled_by_server' | 'already_sent' =
        existingCombined || existingPre30
          ? 'already_sent'
          : evalRes.combinedWindowActive || evalRes.pre30WindowActive
            ? 'scheduled_by_server'
            : 'not_due';

      res.json({
        success: true,
        dateString: evalRes.dateString,
        hasClassesToday: true,
        activeCount: evalRes.activeCount,
        morningStatus,
        pre30Status,
        pre30TriggerTime12h: evalRes.pre30TriggerTime12h,
        authoritativeScheduler: 'external_cron_job',
        pushDispatchedBySync: false,
        firstClassSummary: {
          subjectName: evalRes.firstActiveClass.subjectName,
          subjectCode: evalRes.firstActiveClass.subjectCode || evalRes.firstActiveClass.code,
          startTime: evalRes.firstActiveClass.startTime,
          room: evalRes.firstActiveClass.room,
          teacherName: evalRes.firstActiveClass.teacherName,
        },
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'scheduleNotifications.studentSync',
        fallbackStatus: 500,
        fallbackCode: 'STUDENT_SYNC_FAILED',
        fallbackMessage: 'Schedule alert status check failed.',
      });
    }
  });

  // 2b. Teacher read-only PKT schedule alert status evaluation
  // Authoritative scheduled push delivery is executed strictly by POST /api/notifications/scheduler/tick.
  router.post('/teacher-sync', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const nowMs = getNow();
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      const roles = normalizeRoleList(userDoc);
      const isAdmin = await isCallerMasterAdmin(caller);
      const isTeacher =
        roles.includes('teacher') && cleanStr(userDoc?.teacherStatus).toLowerCase() !== 'revoked';

      if (!isTeacher && !isAdmin) {
        res.status(403).json({
          error: 'Only active teachers can view faculty schedule reminder status.',
          code: 'FORBIDDEN',
        });
        return;
      }

      const karachi = getKarachiDateTime(new Date(nowMs));
      const [schedules, overrideDocs, exceptionDocs, teacherAssignmentDocs, sectionDocs, calendarBundle] =
        await Promise.all([
          resolveAllPublishedSchedules(caller.idToken),
          typeof db.queryDocs === 'function'
            ? db
                .queryDocs(
                  'scheduleOverrides',
                  [{ field: 'date', op: 'EQUAL', value: karachi.dateString }],
                  caller.idToken,
                  200
                )
                .catch(() => listAllDocsPaginated(db, 'scheduleOverrides', caller.idToken))
            : listAllDocsPaginated(db, 'scheduleOverrides', caller.idToken),
          typeof db.queryDocs === 'function'
            ? db
                .queryDocs(
                  'classScheduleExceptions',
                  [{ field: 'occurrenceDate', op: 'EQUAL', value: karachi.dateString }],
                  caller.idToken,
                  200
                )
                .catch(() => listAllDocsPaginated(db, 'classScheduleExceptions', caller.idToken))
            : listAllDocsPaginated(db, 'classScheduleExceptions', caller.idToken),
          typeof db.queryDocs === 'function'
            ? db
                .queryDocs(
                  'subjectTeacherAssignments',
                  [{ field: 'teacherUid', op: 'EQUAL', value: caller.uid }],
                  caller.idToken,
                  200
                )
                .catch(() => listAllDocsPaginated(db, 'subjectTeacherAssignments', caller.idToken))
            : listAllDocsPaginated(db, 'subjectTeacherAssignments', caller.idToken),
          loadCachedOrFreshSectionDocsRoute(caller.idToken),
          loadCachedOrFreshCalendarBundleRoute(caller.idToken),
        ]);

      const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);
      const overridesByClassKey = new Map<string, ScheduleOverrideItem[]>();
      for (const sched of schedules) {
        overridesByClassKey.set(
          cleanScheduleClassKey(sched.classId),
          buildScheduleOverridesFromDocs({
            classId: sched.classId,
            dateString: karachi.dateString,
            overrideDocs,
            exceptionDocs,
          })
        );
      }

      const myAssignments = normalizeActiveTeacherAssignmentDocs(teacherAssignmentDocs).filter(
        (a) => a.teacherUid === caller.uid
      );

      const evalRes = evaluateTeacherScheduleAlertWindows({
        teacherUid: caller.uid,
        teacherEmail: caller.email || cleanStr(userDoc?.email),
        teacherAssignments: myAssignments,
        schedules,
        overridesByClassKey,
        calendarContext: {
          settings: calendarBundle.settings,
          entries: calendarBundle.entries,
        },
        sectionScopeByClassKey,
        nowMs,
      });

      if (!evalRes.hasClassesToday) {
        res.json({
          success: true,
          dateString: evalRes.dateString,
          hasClassesToday: false,
          activeCount: 0,
          morningStatus: 'no_classes',
          pre30TriggeredCount: 0,
          pre30AlreadySentCount: 0,
          authoritativeScheduler: 'external_cron_job',
          pushDispatchedBySync: false,
          classes: [],
        });
        return;
      }

      const safeUid = safeIdSegment(caller.uid);
      const firstClass = evalRes.firstActiveClass;
      const combinedDocId = firstClass
        ? `teacher_sched_combined_${safeUid}_${evalRes.dateString}_${safeIdSegment(firstClass.occurrence.entryId)}_${timeStringToMinutes(firstClass.occurrence.startTime)}_${safeUid}`
        : null;
      const morningDocId = `teacher_sched_morning_${safeUid}_${evalRes.dateString}_${safeUid}`;

      const [existingCombined, existingMorning] = await Promise.all([
        combinedDocId ? db.getDoc('notifications', combinedDocId, caller.idToken).catch(() => null) : Promise.resolve(null),
        db.getDoc('notifications', morningDocId, caller.idToken).catch(() => null),
      ]);

      const morningStatus: 'not_due' | 'scheduled_by_server' | 'already_sent' =
        existingCombined || existingMorning
          ? 'already_sent'
          : evalRes.combinedWindowActive || evalRes.morningWindowActive
            ? 'scheduled_by_server'
            : 'not_due';

      let pre30AlreadySentCount = 0;
      if (existingCombined) {
        pre30AlreadySentCount = evalRes.duePre30Classes.length;
      } else if (evalRes.duePre30Classes.length > 0) {
        const pre30Docs = await Promise.all(
          evalRes.duePre30Classes.map((dueClass) => {
            const pre30DocId = `teacher_sched_pre30_${safeUid}_${dueClass.classKey}_${evalRes.dateString}_${safeIdSegment(dueClass.occurrence.entryId)}_${timeStringToMinutes(dueClass.occurrence.startTime)}_${safeUid}`;
            return db.getDoc('notifications', pre30DocId, caller.idToken).catch(() => null);
          })
        );
        pre30AlreadySentCount = pre30Docs.filter(Boolean).length;
      }

      res.json({
        success: true,
        dateString: evalRes.dateString,
        hasClassesToday: true,
        activeCount: evalRes.activeCount,
        morningStatus,
        pre30TriggeredCount: 0,
        pre30AlreadySentCount,
        authoritativeScheduler: 'external_cron_job',
        pushDispatchedBySync: false,
        classes: evalRes.classes.map((c) => ({
          entryId: c.occurrence.entryId,
          subjectName: c.occurrence.subjectName,
          subjectCode: c.occurrence.subjectCode || c.occurrence.code || '',
          sectionLabel: c.sectionLabel,
          startTime: c.occurrence.startTime,
          endTime: c.occurrence.endTime,
          room: c.occurrence.room || 'TBA',
          pre30TriggerTime12h: c.pre30TriggerTime12h,
        })),
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'scheduleNotifications.teacherSync',
        fallbackStatus: 500,
        fallbackCode: 'TEACHER_SYNC_FAILED',
        fallbackMessage: 'Teacher schedule alert status check failed.',
      });
    }
  });

  // 2c. Authoritative CR / GR One-Click Instant "Notify Teacher" with 5-Minute Cooldown
  router.post('/notify-teacher', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const nowMs = getNow();
      const karachi = getKarachiDateTime(new Date(nowMs));
      const [userDoc, crAssignments, grAssignments] = await Promise.all([
        db.getDoc('users', caller.uid, caller.idToken).catch(() => null),
        typeof db.queryDocs === 'function'
          ? db
              .queryDocs(
                'crAssignments',
                [{ field: 'uid', op: 'EQUAL', value: caller.uid }],
                caller.idToken,
                50
              )
              .catch(() => [])
          : db.listDocs('crAssignments', caller.idToken, 300).catch(() => []),
        typeof db.queryDocs === 'function'
          ? db
              .queryDocs(
                'grAssignments',
                [{ field: 'uid', op: 'EQUAL', value: caller.uid }],
                caller.idToken,
                50
              )
              .catch(() => [])
          : db.listDocs('grAssignments', caller.idToken, 300).catch(() => []),
      ]);

      const roles = normalizeRoleList(userDoc);
      const isAdmin = await isCallerMasterAdmin(caller);

      const callerActiveCR = crAssignments.find((a) => {
        const d = a.data || {};
        return (
          cleanStr(d.status || 'active').toLowerCase() === 'active' &&
          (cleanStr(d.studentUid || d.uid) === caller.uid ||
            (caller.email && cleanStr(d.studentEmail || d.email).toLowerCase() === caller.email.toLowerCase()))
        );
      });
      const callerActiveGR = grAssignments.find((a) => {
        const d = a.data || {};
        return (
          cleanStr(d.status || 'active').toLowerCase() === 'active' &&
          (cleanStr(d.studentUid || d.uid) === caller.uid ||
            (caller.email && cleanStr(d.studentEmail || d.email).toLowerCase() === caller.email.toLowerCase()))
        );
      });

      const hasCRRole =
        Boolean(callerActiveCR) ||
        ((Boolean(userDoc?.isCR) || cleanStr(userDoc?.crStatus).toLowerCase() === 'active' || roles.includes('cr')) &&
          cleanStr(userDoc?.crStatus).toLowerCase() !== 'revoked');
      const hasGRRole =
        Boolean(callerActiveGR) ||
        ((Boolean(userDoc?.isGR) || cleanStr(userDoc?.grStatus).toLowerCase() === 'active' || roles.includes('gr')) &&
          cleanStr(userDoc?.grStatus).toLowerCase() !== 'revoked');

      if (!isAdmin && !hasCRRole && !hasGRRole) {
        res.status(403).json({
          error: 'Only an active Class Representative (CR) or Girl Representative (GR) can notify a teacher.',
          code: 'FORBIDDEN',
        });
        return;
      }

      const requestedMode = cleanStr(req.body?.representativeMode).toLowerCase();
      const senderRole: 'cr' | 'gr' =
        requestedMode === 'gr' && (hasGRRole || isAdmin)
          ? 'gr'
          : requestedMode === 'cr' && (hasCRRole || isAdmin)
            ? 'cr'
            : hasGRRole && !hasCRRole
              ? 'gr'
              : 'cr';

      const requestedClass = cleanStr(
        req.body?.assignedClass || req.body?.classId || userDoc?.assignedClass
      );
      const explicitSectionId = cleanStr(req.body?.sectionId);
      const requestedSectionId = explicitSectionId || cleanStr(userDoc?.sectionId);

      if (!requestedClass) {
        res.status(400).json({
          error: 'Assigned class/section is required to notify a teacher.',
          code: 'INVALID_PAYLOAD',
        });
        return;
      }

      // Enforce strict section scope for CR / GR callers
      if (!isAdmin) {
        const repRecord = senderRole === 'gr' ? callerActiveGR?.data : callerActiveCR?.data;
        const repClassContext = {
          assignedClass: cleanStr(repRecord?.assignedClass || userDoc?.assignedClass),
          className: cleanStr(repRecord?.className || userDoc?.className),
          sectionName: cleanStr(repRecord?.sectionName || userDoc?.sectionName),
          sectionId: cleanStr(repRecord?.sectionId || userDoc?.sectionId),
        };
        const labelMatches = doClassSectionLabelsMatch(requestedClass, repClassContext);
        const explicitSectionMatches =
          !explicitSectionId ||
          !repClassContext.sectionId ||
          explicitSectionId === repClassContext.sectionId;

        if (!labelMatches || !explicitSectionMatches) {
          res.status(403).json({
            error: 'You can only send teacher reminders for your own assigned class section.',
            code: 'SECTION_SCOPE_MISMATCH',
          });
          return;
        }
      }

      const entryId = cleanStr(req.body?.entryId);
      const subjectId = cleanStr(req.body?.subjectId);
      const subjectNameInput = cleanStr(req.body?.subjectName);
      const subjectCodeInput = cleanStr(req.body?.subjectCode);
      const displayTimeInput = cleanStr(req.body?.displayTime || req.body?.startTime);
      const roomInput = cleanStr(req.body?.room);
      const hintedTeacherUid = cleanStr(req.body?.teacherUid);
      const hintedTeacherEmail = cleanStr(req.body?.teacherEmail).toLowerCase();
      const hintedTeacherName = cleanStr(req.body?.teacherName);

      if (!subjectId && !subjectNameInput && !entryId) {
        res.status(400).json({
          error: 'Please select a scheduled class before notifying the teacher.',
          code: 'INVALID_PAYLOAD',
        });
        return;
      }

      const classKey = cleanScheduleClassKey(requestedClass);
      const [schedDocDirect, configDocDirect, directAssignmentDocs] = await Promise.all([
        db.getDoc('schedules', `schedule_${classKey}`, caller.idToken).catch(() => null),
        db.getDoc('scheduleNotificationConfigs', classKey, caller.idToken).catch(() => null),
        typeof db.queryDocs === 'function'
          ? db
              .queryDocs(
                'subjectTeacherAssignments',
                [{ field: 'assignedClass', op: 'EQUAL', value: requestedClass }],
                caller.idToken,
                100
              )
              .catch(() => [])
          : Promise.resolve([]),
      ]);

      let matchedSchedFromList: Record<string, any> | null =
        configDocDirect && configDocDirect.status !== 'draft' && Array.isArray(configDocDirect.items)
          ? configDocDirect
          : null;

      if ((!schedDocDirect || !Array.isArray(schedDocDirect.items)) && !matchedSchedFromList && !mirroredSchedulesByClassKey.has(classKey)) {
        const [allSchedDocs, allConfigDocs] = await Promise.all([
          db.listDocs('schedules', caller.idToken, 200).catch(() => []),
          db.listDocs('scheduleNotificationConfigs', caller.idToken, 200).catch(() => []),
        ]);
        matchedSchedFromList =
          allSchedDocs.find(
            (doc) =>
              doc.data?.status !== 'draft' &&
              Array.isArray(doc.data?.items) &&
              doClassSectionLabelsMatch(cleanStr(doc.data?.classId), { assignedClass: requestedClass })
          )?.data ||
          allConfigDocs.find(
            (doc) =>
              doc.data?.status !== 'draft' &&
              Array.isArray(doc.data?.items) &&
              doClassSectionLabelsMatch(cleanStr(doc.data?.classId), { assignedClass: requestedClass })
          )?.data ||
          null;
      }

      const schedDoc = schedDocDirect || matchedSchedFromList;
      const scheduleItems: any[] = Array.isArray(schedDoc?.items)
        ? schedDoc.items
        : mirroredSchedulesByClassKey.get(classKey)?.items || [];

      const matchedEntry = scheduleItems.find((item) => {
        if (entryId && cleanStr(item.id) === entryId) return true;
        if (subjectId && cleanStr(item.subjectId) === subjectId) return true;
        if (
          subjectNameInput &&
          cleanStr(item.subjectName).toLowerCase() === subjectNameInput.toLowerCase()
        ) {
          return true;
        }
        return false;
      });

      const resolvedSubjectId = cleanStr(matchedEntry?.subjectId || subjectId);
      const resolvedSubjectName = cleanStr(matchedEntry?.subjectName || subjectNameInput || 'Class');
      const resolvedSubjectCode = cleanStr(
        matchedEntry?.subjectCode || matchedEntry?.code || subjectCodeInput
      );
      const resolvedStartTime = cleanStr(matchedEntry?.startTime || displayTimeInput);
      const resolvedDisplayTime =
        displayTimeInput ||
        (matchedEntry?.startTime && matchedEntry?.endTime
          ? `${formatTime12hSafe(matchedEntry.startTime)} - ${formatTime12hSafe(matchedEntry.endTime)}`
          : formatTime12hSafe(resolvedStartTime));
      const resolvedRoom = cleanStr(matchedEntry?.room || roomInput || 'Classroom');

      // Authoritatively resolve the real teacher UID, email & name (NEVER guess emails!)
      let resolvedTeacherUid = cleanStr(matchedEntry?.teacherUid || hintedTeacherUid);
      let resolvedTeacherEmail = cleanStr(matchedEntry?.teacherEmail || hintedTeacherEmail).toLowerCase();
      let resolvedTeacherName = cleanStr(matchedEntry?.teacherName || hintedTeacherName);

      // Lookup active subjectTeacherAssignment (avoid full listDocs when direct query or schedule slot already provides assignment)
      let teacherAssignmentDocs = directAssignmentDocs;
      if (teacherAssignmentDocs.length === 0 && (!resolvedTeacherUid || !resolvedTeacherEmail)) {
        teacherAssignmentDocs = await db.listDocs('subjectTeacherAssignments', caller.idToken, 500).catch(() => []);
      }
      const activeAssignments = normalizeActiveTeacherAssignmentDocs(teacherAssignmentDocs);

      const matchedAssignment = activeAssignments.find((a) => {
        if (matchedEntry) {
          return doesScheduleEntryBelongToTeacherAssignment({
            entry: {
              id: cleanStr(matchedEntry.id || entryId || 'slot'),
              day: matchedEntry.day || 'Mon',
              startTime: cleanStr(matchedEntry.startTime || '09:00'),
              endTime: cleanStr(matchedEntry.endTime || '10:00'),
              subjectId: resolvedSubjectId,
              subjectName: resolvedSubjectName,
              subjectCode: resolvedSubjectCode,
              teacherUid: cleanStr(matchedEntry.teacherUid),
              teacherEmail: cleanStr(matchedEntry.teacherEmail),
            },
            scheduleClassId: requestedClass,
            assignment: a,
          });
        }
        if (!doClassSectionLabelsMatch(requestedClass, a)) return false;
        if (resolvedSubjectId && a.subjectId === resolvedSubjectId) return true;
        if (
          resolvedSubjectCode &&
          a.subjectCode &&
          a.subjectCode.toUpperCase() === resolvedSubjectCode.toUpperCase()
        ) {
          return true;
        }
        if (
          resolvedSubjectName &&
          a.subjectName &&
          a.subjectName.toLowerCase() === resolvedSubjectName.toLowerCase()
        ) {
          return true;
        }
        return false;
      });

      if (matchedAssignment) {
        if (!resolvedTeacherUid) resolvedTeacherUid = matchedAssignment.teacherUid;
        if (!resolvedTeacherEmail && matchedAssignment.teacherEmail) {
          resolvedTeacherEmail = matchedAssignment.teacherEmail.toLowerCase();
        }
      }

      // Fallback to direct subject doc (then listDocs only if unresolved)
      if (!resolvedTeacherUid || !resolvedTeacherEmail) {
        let matchedSubjectData: Record<string, any> | null = null;
        if (resolvedSubjectId) {
          const [directSub, directPublicOffering] = await Promise.all([
            db.getDoc('subjects', resolvedSubjectId, caller.idToken).catch(() => null),
            db.getDoc('publicSubjectOfferings', resolvedSubjectId, caller.idToken).catch(() => null),
          ]);
          matchedSubjectData = directSub || directPublicOffering;
        }
        if (!matchedSubjectData) {
          const [privateSubjectDocs, publicOfferingDocs] = await Promise.all([
            db.listDocs('subjects', caller.idToken, 500).catch(() => []),
            db.listDocs('publicSubjectOfferings', caller.idToken, 500).catch(() => []),
          ]);
          const subjectDocs = privateSubjectDocs.length > 0 ? privateSubjectDocs : publicOfferingDocs;
          const matchedSubjectDoc = subjectDocs.find((s) => {
            const d = s.data || {};
            if (resolvedSubjectId && (s.id === resolvedSubjectId || cleanStr(d.id) === resolvedSubjectId)) {
              return true;
            }
            if (
              resolvedSubjectName &&
              cleanStr(d.name || d.subjectName).toLowerCase() === resolvedSubjectName.toLowerCase() &&
              (!d.assignedClass || doClassSectionLabelsMatch(requestedClass, { assignedClass: cleanStr(d.assignedClass) }))
            ) {
              return true;
            }
            return false;
          });
          matchedSubjectData = matchedSubjectDoc?.data || null;
        }
        if (matchedSubjectData) {
          if (!resolvedTeacherUid) resolvedTeacherUid = cleanStr(matchedSubjectData.teacherUid);
          if (!resolvedTeacherEmail) {
            resolvedTeacherEmail = cleanStr(matchedSubjectData.teacherEmail).toLowerCase();
          }
          if (!resolvedTeacherName) {
            resolvedTeacherName = cleanStr(
              matchedSubjectData.teacherName || matchedSubjectData.teacher || matchedSubjectData.assignedTeacher
            );
          }
        }
      }

      // Targeted hydration from users collection (getDoc / queryDocs first; avoid scanning all 1000 users!)
      if (!resolvedTeacherUid && resolvedTeacherEmail) {
        let userByEmail: Record<string, any> | null = null;
        if (typeof db.queryDocs === 'function') {
          const qUsers = await db
            .queryDocs('users', [{ field: 'email', op: 'EQUAL', value: resolvedTeacherEmail }], caller.idToken, 5)
            .catch(() => []);
          userByEmail = qUsers[0]?.data || null;
          if (userByEmail && !userByEmail.uid && qUsers[0]?.id) {
            userByEmail = { ...userByEmail, uid: qUsers[0].id };
          }
        } else {
          const userDocs = await db.listDocs('users', caller.idToken, 1000).catch(() => []);
          const found = userDocs.find(
            (u) => cleanStr(u.data?.email).toLowerCase() === resolvedTeacherEmail
          );
          if (found) {
            userByEmail = { ...found.data, uid: cleanStr(found.data?.uid || found.id) };
          }
        }
        if (userByEmail?.uid) {
          resolvedTeacherUid = cleanStr(userByEmail.uid);
          if (!resolvedTeacherName && userByEmail.name) {
            resolvedTeacherName = cleanStr(userByEmail.name);
          }
        }
      }
      if (resolvedTeacherUid && (!resolvedTeacherEmail || !resolvedTeacherName)) {
        const u = await db.getDoc('users', resolvedTeacherUid, caller.idToken).catch(() => null);
        if (u) {
          if (!resolvedTeacherEmail && u.email) {
            resolvedTeacherEmail = cleanStr(u.email).toLowerCase();
          }
          if (!resolvedTeacherName && u.name) {
            resolvedTeacherName = cleanStr(u.name);
          }
        }
      }

      if (!resolvedTeacherUid) {
        res.status(422).json({
          error:
            'No active faculty account is linked to this class yet. Ask the Master Admin to assign a teacher to this subject.',
          code: 'TEACHER_NOT_ASSIGNED',
        });
        return;
      }

      // Enforce 5-minute (300-second) cooldown per (section, class/subject, PKT date)
      const cooldownSubjectKey = safeIdSegment(
        entryId || resolvedSubjectId || resolvedSubjectCode || resolvedSubjectName.toLowerCase()
      );
      const cooldownKey = `cr_notify_${classKey}_${karachi.dateString}_${cooldownSubjectKey}`;
      const cooldownWindowMs = CR_GR_NOTIFY_TEACHER_COOLDOWN_SECONDS * 1000;

      let lastSentMs = localTeacherReminderCooldowns.get(cooldownKey) || 0;
      const persistedCooldown = await db
        .getDoc('teacherReminderCooldowns', cooldownKey, caller.idToken)
        .catch(() => null);
      if (persistedCooldown?.lastSentAtMs) {
        const persistedMs = Number(persistedCooldown.lastSentAtMs);
        if (Number.isFinite(persistedMs) && persistedMs > lastSentMs) {
          lastSentMs = persistedMs;
        }
      }

      const elapsedMs = nowMs - lastSentMs;
      if (lastSentMs > 0 && elapsedMs < cooldownWindowMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((cooldownWindowMs - elapsedMs) / 1000));
        const nextAllowedAt = new Date(lastSentMs + cooldownWindowMs).toISOString();
        res.status(429).json({
          error: `Reminder already sent for ${resolvedSubjectName}. Please wait ${Math.ceil(retryAfterSeconds / 60)} min before sending again.`,
          code: 'COOLDOWN_ACTIVE',
          retryAfterSeconds,
          nextAllowedAt,
        });
        return;
      }

      const senderName = cleanStr(
        userDoc?.name ||
          (caller.email ? caller.email.split('@')[0] : '') ||
          (senderRole === 'gr' ? 'GR' : 'CR')
      );
      const payload = formatRepresentativeNotifyTeacherPayload({
        senderRole,
        senderName,
        subjectName: resolvedSubjectName,
        subjectCode: resolvedSubjectCode || null,
        sectionLabel: requestedClass,
        displayTime: resolvedDisplayTime,
        room: resolvedRoom,
      });

      const eventId = `rep_notify_${classKey}_${karachi.dateString}_${cooldownSubjectKey}_${nowMs}`;
      const docIdPrefix = `teacher_rep_notify_${safeIdSegment(eventId)}`;

      const delivery = await fanOutNotificationsAndPush({
        db,
        idToken: caller.idToken,
        docIdPrefix,
        recipients: [
          {
            uid: resolvedTeacherUid,
            email: resolvedTeacherEmail || undefined,
            role: 'teacher',
          },
        ],
        category: 'scheduleReminders',
        eventType: 'cr_gr_class_reminder',
        title: payload.title,
        body: payload.body,
        url: payload.url,
        eventId,
        nowMs,
        actionTab: 'today-classes',
        sectionId: requestedSectionId || null,
        assignedClass: requestedClass,
        subjectId: resolvedSubjectId || null,
        subjectName: resolvedSubjectName,
        subjectCode: resolvedSubjectCode || null,
        extraFields: {
          senderRole,
          senderName,
          senderUid: caller.uid,
          occurrenceDate: karachi.dateString,
          displayTime: resolvedDisplayTime,
          room: resolvedRoom,
          entryId: entryId || cleanStr(matchedEntry?.id) || null,
          teacherName: resolvedTeacherName || 'Faculty Instructor',
        },
      });

      const sentAtLabel = formatTime12hSafe(karachi.time);
      const alertDocId = `talert_${classKey}_${karachi.dateString}_${cooldownSubjectKey}_${nowMs}`;

      // Mirror real teacher alert record for immediate arrival banner/chime & CR/GR sent history
      await db
        .setDoc(
          'teacherAlerts',
          alertDocId,
          {
            id: alertDocId,
            classId: requestedClass,
            sectionId: requestedSectionId || null,
            entryId: entryId || cleanStr(matchedEntry?.id) || null,
            subjectId: resolvedSubjectId || null,
            subjectName: resolvedSubjectName,
            subjectCode: resolvedSubjectCode || null,
            teacherUid: resolvedTeacherUid,
            teacherName: resolvedTeacherName || 'Faculty Instructor',
            teacherEmail: resolvedTeacherEmail || '',
            sentByCRUid: caller.uid,
            sentByCRName: senderName,
            senderRole,
            scheduledTime: resolvedDisplayTime,
            room: resolvedRoom,
            message: payload.body,
            occurrenceDate: karachi.dateString,
            sentAt: sentAtLabel,
            timestamp: new Date(nowMs).toISOString(),
            status: 'Delivered',
            pushSent: delivery.pushSent,
          },
          caller.idToken
        )
        .catch(() => {});

      localTeacherReminderCooldowns.set(cooldownKey, nowMs);
      const nextAllowedAt = new Date(nowMs + cooldownWindowMs).toISOString();
      await db
        .setDoc(
          'teacherReminderCooldowns',
          cooldownKey,
          {
            id: cooldownKey,
            classId: requestedClass,
            classKey,
            dateString: karachi.dateString,
            entryKey: cooldownSubjectKey,
            teacherUid: resolvedTeacherUid,
            senderUid: caller.uid,
            senderRole,
            lastSentAtMs: nowMs,
            lastSentAt: new Date(nowMs).toISOString(),
            nextAllowedAt,
          },
          caller.idToken
        )
        .catch(() => {});

      res.json({
        success: true,
        notificationId: `${docIdPrefix}_${safeIdSegment(resolvedTeacherUid)}`,
        alertId: alertDocId,
        teacherUid: resolvedTeacherUid,
        teacherName: resolvedTeacherName || 'Faculty Instructor',
        teacherEmail: resolvedTeacherEmail || '',
        senderRole,
        senderName,
        subjectName: resolvedSubjectName,
        assignedClass: requestedClass,
        displayTime: resolvedDisplayTime,
        room: resolvedRoom,
        sentAt: sentAtLabel,
        cooldownSeconds: CR_GR_NOTIFY_TEACHER_COOLDOWN_SECONDS,
        retryAfterSeconds: CR_GR_NOTIFY_TEACHER_COOLDOWN_SECONDS,
        nextAllowedAt,
        inAppSent: delivery.inAppSent,
        pushSent: delivery.pushSent,
        pushConfigured: isPushVapidConfigured(),
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'scheduleNotifications.notifyTeacher',
        fallbackStatus: 500,
        fallbackCode: 'NOTIFY_TEACHER_FAILED',
        fallbackMessage: 'Failed to notify teacher.',
      });
    }
  });

  // 3. Unified RBAC-protected broadcast (writes persistent in-app `notifications` + Web Push)
  router.post('/broadcast-event', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const category = cleanStr(req.body?.category) as PwaNotificationCategory;
      if (
        ![
          'cancellations',
          'assignments',
          'marks',
          'scheduleReminders',
          'attendance',
        ].includes(category)
      ) {
        res.status(400).json({ error: 'Invalid notification category.', code: 'INVALID_CATEGORY' });
        return;
      }

      const title = cleanStr(req.body?.title).slice(0, 120);
      const body = cleanStr(req.body?.body).slice(0, 260);
      if (!title || !body) {
        res.status(400).json({
          error: 'Notification title and body are required.',
          code: 'INVALID_PAYLOAD',
        });
        return;
      }

      const rawUrl = cleanStr(req.body?.url);
      if (rawUrl && sanitizeNotificationTargetUrl(rawUrl) !== rawUrl) {
        res.status(400).json({
          error: 'Notification target URL must be a relative in-app path starting with "/".',
          code: 'INVALID_NOTIFICATION_URL',
        });
        return;
      }

      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      const audienceRoles: string[] | undefined = Array.isArray(req.body?.audienceRoles)
        ? req.body.audienceRoles.map((r: any) => cleanStr(r).toLowerCase()).filter(Boolean)
        : undefined;
      const explicitRecipientUids: string[] | undefined = Array.isArray(req.body?.recipientUids)
        ? req.body.recipientUids.map((u: any) => cleanStr(u)).filter(Boolean)
        : undefined;

      const eventType = cleanStr(req.body?.eventType) || category;
      const eventId = cleanStr(req.body?.eventId) || `${eventType}_${getNow()}`;
      const rawGender = cleanStr(req.body?.targetGender).toLowerCase();
      const targetGender: BroadcastGenderTarget =
        rawGender === 'male' || rawGender === 'female' ? rawGender : 'all';

      const scopeVerdict = await validateStaffBroadcastScope({
        db,
        caller,
        userDoc,
        sectionId: cleanStr(req.body?.sectionId) || null,
        classId: cleanStr(req.body?.classId) || null,
        targetClass: cleanStr(req.body?.targetClass) || null,
        subjectId: cleanStr(req.body?.subjectId) || null,
        recipientUids: explicitRecipientUids,
        audienceRoles,
      });

      if (!scopeVerdict.allowed) {
        res.status(scopeVerdict.statusCode || 403).json({
          error:
            scopeVerdict.error ||
            'Only Master Admin, active Teachers, CRs, or GRs can broadcast portal notifications.',
          code: scopeVerdict.code || 'FORBIDDEN',
        });
        return;
      }

      const classId = scopeVerdict.effectiveClassId;
      const sectionId = scopeVerdict.effectiveSectionId;
      const targetClass = scopeVerdict.effectiveTargetClass;

      const recipients = await resolveAuthoritativeSystemEventRecipients({
        db,
        caller,
        idToken: caller.idToken,
        isAdmin: Boolean(scopeVerdict.roleSummary?.isAdmin),
        category,
        classId,
        sectionId,
        targetClass,
        audienceRoles,
        targetGender,
        explicitRecipientUids,
        excludeUid: caller.uid,
      });

      const result = await fanOutNotificationsAndPush({
        db,
        idToken: caller.idToken,
        docIdPrefix: `evt_${safeIdSegment(eventType)}_${safeIdSegment(eventId)}`,
        recipients,
        category,
        eventType,
        title,
        body,
        url: sanitizeNotificationTargetUrl(rawUrl || '/home'),
        eventId,
        senderUid: caller.uid,
        nowMs: getNow(),
        actionTab: cleanStr(req.body?.actionTab) || undefined,
        classId,
        sectionId,
        assignedClass: targetClass,
        subjectId: cleanStr(req.body?.subjectId) || null,
        subjectName: cleanStr(req.body?.subjectName) || null,
        subjectCode: cleanStr(req.body?.subjectCode) || null,
        excludeUid: caller.uid,
        sendNotificationFn: options.sendNotificationFn,
      });

      res.json({
        success: true,
        ...result,
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'scheduleNotifications.broadcastEvent',
        fallbackStatus: 500,
        fallbackCode: 'BROADCAST_FAILED',
        fallbackMessage: 'Broadcast notification failed.',
      });
    }
  });

  // 4. Protected external cron-job.org scheduler tick (X-Cron-Secret ONLY; no query secrets; no Firebase ID token alone)
  router.post('/scheduler/tick', async (req: Request, res: Response) => {
    const correlationId = `corr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    res.setHeader('X-Correlation-Id', correlationId);

    try {
      const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
      if (!checkTickRateLimit(clientIp, Date.now())) {
        res.status(429).json({
          error: 'Too many scheduler requests. Please wait before retrying.',
          code: 'RATE_LIMITED',
          correlationId,
        });
        return;
      }

      // Reject any attempt to pass secrets via URL query parameters
      if (hasQueryStringSecretAttempt(req)) {
        res.status(401).json({
          error: 'Cron secret must be sent strictly via the X-Cron-Secret header, never in URL query parameters.',
          code: 'QUERY_SECRET_FORBIDDEN',
          correlationId,
        });
        return;
      }

      // Require HTTPS in production (direct TLS or trusted Cloud Run X-Forwarded-Proto: https)
      if (requireHttps && !isHttpsRequest(req)) {
        res.status(403).json({
          error: 'Scheduler endpoint requires HTTPS in production.',
          code: 'HTTPS_REQUIRED',
          correlationId,
        });
        return;
      }

      const authMode = resolveSchedulerAuthMode(options.schedulerAuthMode);
      if (authMode !== 'secret') {
        res.status(503).json({
          error: 'Unsupported SCHEDULER_AUTH_MODE configuration. Expected SCHEDULER_AUTH_MODE=secret.',
          code: 'SCHEDULER_AUTH_MISCONFIGURED',
          correlationId,
        });
        return;
      }

      const configuredSecret = cleanStr(options.cronSecret ?? process.env.NOTIFICATION_CRON_SECRET);
      if (!isValidConfiguredCronSecret(configuredSecret)) {
        res.status(503).json({
          error: 'Scheduler secret is not configured. Failing closed until NOTIFICATION_CRON_SECRET is set.',
          code: 'SCHEDULER_SECRET_NOT_CONFIGURED',
          correlationId,
        });
        return;
      }

      const headerSecretRaw = req.headers['x-cron-secret'];
      const headerSecret = Array.isArray(headerSecretRaw)
        ? cleanStr(headerSecretRaw[0])
        : cleanStr(headerSecretRaw);

      if (!headerSecret || !timingSafeSecretMatch(headerSecret, configuredSecret)) {
        res.status(401).json({
          error: 'Valid X-Cron-Secret header is required.',
          code: 'UNAUTHORIZED',
          correlationId,
        });
        return;
      }

      if (options.hasAdminDb === false) {
        healthSnapshot = {
          ...getHealthSnapshot(),
          lastSchedulerTickStatus: 'error',
          lastSchedulerErrorStage: 'firebase_init',
          lastSchedulerErrorCode: 'ADMIN_DB_UNAVAILABLE',
          lastSchedulerCorrelationId: correlationId,
        };
        emitStructuredLog(
          'scheduler_tick_error',
          {
            correlationId,
            stage: 'firebase_init',
            errorCode: 'ADMIN_DB_UNAVAILABLE',
            errorMessage: 'Firestore Admin SDK access is unavailable for automated cron ticks.',
          },
          'error'
        );
        res.status(503).json({
          error:
            'Firestore Admin SDK access is unavailable for automated cron ticks. Scheduler failed closed instead of returning an empty result.',
          code: 'ADMIN_DB_UNAVAILABLE',
          firestoreMode: 'rest_fallback',
          stage: 'firebase_init',
          correlationId,
        });
        return;
      }

      const summary = await runSchedulerTick('', { correlationId });
      res.status(200).json({ ...summary, correlationId });
    } catch (err: any) {
      const diag = (err as any)?.__schedulerDiagnostic as
        | {
            correlationId?: string;
            stage?: SchedulerExecutionStage;
            errorCode?: string;
            operationName?: string | null;
            logged?: boolean;
          }
        | undefined;
      const stage: SchedulerExecutionStage = diag?.stage || 'unknown';
      if (!diag?.logged) {
        const safeErr = sanitizeSchedulerError(err, [cleanStr(options.cronSecret)]);
        healthSnapshot = {
          ...getHealthSnapshot(),
          lastSchedulerTickStatus: 'error',
          lastSchedulerErrorStage: stage,
          lastSchedulerErrorCode: safeErr.code,
          lastSchedulerCorrelationId: correlationId,
        };
        emitStructuredLog(
          'scheduler_tick_error',
          {
            correlationId,
            stage,
            ...(diag?.operationName ? { operationName: diag.operationName } : {}),
            errorName: safeErr.name,
            errorCode: safeErr.code,
            firebaseErrorCode: safeErr.firebaseErrorCode,
            rawErrorCode: safeErr.rawErrorCode,
            errorMessage: safeErr.message,
            retryable: safeErr.retryable,
            isPermissionOrAuthError: safeErr.isPermissionOrAuthError,
            isMissingIndexError: safeErr.isMissingIndexError,
            isQuotaOrRateLimitError: safeErr.isQuotaOrRateLimitError,
            runtime: safeRuntimeDiagnostics,
          },
          'error'
        );
      }
      res.status(503).json({
        error: 'Temporary scheduler database or dispatch error. Retry on next tick.',
        code: 'SCHEDULER_TEMPORARY_UNAVAILABLE',
        stage,
        correlationId: diag?.correlationId || correlationId,
      });
    }
  });

  async function isCallerMasterAdmin(
    caller: InvitationVerifiedCaller | null
  ): Promise<boolean> {
    const verdict = await evaluateMasterAdminAuthorization({
      caller,
      getDoc: (collection, docId, token) => db.getDoc(collection, docId, token),
    });
    return verdict.allowed;
  }

  function parseSimulatedNowMs(input?: {
    simulatedNowIso?: string | null;
    date?: string | null;
    time?: string | null;
  }): { ok: true; nowMs: number } | { ok: false; error: string } {
    const rawIso = cleanStr(input?.simulatedNowIso);
    const rawDate = cleanStr(input?.date);
    const rawTime = cleanStr(input?.time);

    if (rawIso) {
      const parsed = Date.parse(rawIso);
      if (!Number.isFinite(parsed)) {
        return { ok: false, error: 'Invalid simulatedNowIso timestamp.' };
      }
      return { ok: true, nowMs: parsed };
    }

    if (rawDate || rawTime) {
      const karachiNow = getKarachiDateTime(new Date(getNow()));
      const effectiveDate = rawDate || karachiNow.dateString;
      const effectiveTime = rawTime || karachiNow.time;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) {
        return { ok: false, error: 'Simulation date must use YYYY-MM-DD format.' };
      }
      if (!/^\d{2}:\d{2}(:\d{2})?$/.test(effectiveTime)) {
        return { ok: false, error: 'Simulation time must use HH:MM (24-hour PKT) format.' };
      }
      const timeWithSeconds = effectiveTime.length === 5 ? `${effectiveTime}:00` : effectiveTime;
      const parsed = Date.parse(`${effectiveDate}T${timeWithSeconds}+05:00`);
      if (!Number.isFinite(parsed)) {
        return { ok: false, error: 'Invalid PKT simulation date/time combination.' };
      }
      return { ok: true, nowMs: parsed };
    }

    return { ok: true, nowMs: getNow() };
  }

  /**
   * Read-only dry-run evaluation for Master Admin diagnostics.
   * NEVER sends push notifications and NEVER writes to notifications, notificationLogs,
   * notificationSchedulerLog, or notificationSchedulerState.
   */
  async function runSchedulerSimulation(
    idToken: string,
    params?: {
      simulatedNowIso?: string | null;
      date?: string | null;
      time?: string | null;
      sectionKey?: string | null;
    }
  ) {
    const parsedTime = parseSimulatedNowMs(params);
    if (!parsedTime.ok) {
      throw Object.assign(new Error(parsedTime.error), { statusCode: 400, code: 'INVALID_SIMULATION_TIME' });
    }

    const simulatedNowMs = parsedTime.nowMs;
    const karachi = getKarachiDateTime(new Date(simulatedNowMs));
    const filterKey = cleanStr(params?.sectionKey) ? cleanScheduleClassKey(cleanStr(params?.sectionKey)) : '';

    const [
      schedDocs,
      configDocs,
      overrideDocs,
      exceptionDocs,
      teacherAssignmentDocs,
      legacyTeacherAssignmentDocs,
      userDocs,
      sectionDocs,
      enrollmentDocs,
      crAssignmentDocs,
      grAssignmentDocs,
      existingSchedulerLogDocs,
      pushSubscriptionDocs,
      calendarBundle,
    ] = await Promise.all([
      listAllDocsPaginated(db, 'schedules', idToken),
      listAllDocsPaginated(db, 'scheduleNotificationConfigs', idToken),
      listAllDocsPaginated(db, 'scheduleOverrides', idToken),
      listAllDocsPaginated(db, 'classScheduleExceptions', idToken),
      listAllDocsPaginated(db, 'subjectTeacherAssignments', idToken),
      listAllDocsPaginated(db, 'teacherAssignments', idToken),
      listAllDocsPaginated(db, 'users', idToken),
      listAllDocsPaginated(db, 'sections', idToken),
      listAllDocsPaginated(db, 'studentEnrollments', idToken),
      listAllDocsPaginated(db, 'crAssignments', idToken),
      listAllDocsPaginated(db, 'grAssignments', idToken),
      listAllDocsPaginated(db, 'notificationSchedulerLog', idToken),
      listAllDocsPaginated(db, 'pushSubscriptions', idToken),
      loadAcademicCalendarBundle(db, idToken),
    ]);

    const publishedSchedules = await resolveAllPublishedSchedulesFromDocs(schedDocs, configDocs);
    const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);

    const existingLogsByKey = new Map<string, Record<string, any>>();
    for (const logDoc of existingSchedulerLogDocs) {
      existingLogsByKey.set(logDoc.id, logDoc.data || {});
    }

    const usersByUid = new Map<string, Record<string, any>>();
    const usersByEmail = new Map<string, { uid: string; email: string; revoked: boolean }>();
    const teachersByUid = new Map<string, { uid: string; email: string }>();
    for (const u of userDocs) {
      const d = u.data || {};
      const uid = cleanStr(d.uid || u.id);
      const email = cleanStr(d.email).toLowerCase();
      if (uid) usersByUid.set(uid, { ...d, uid });
      const status = cleanStr(d.status || 'active').toLowerCase();
      const revoked =
        cleanStr(d.teacherStatus).toLowerCase() === 'revoked' ||
        status === 'suspended' ||
        status === 'deleted' ||
        status === 'inactive' ||
        d.isDeleted === true ||
        d.disabled === true;
      if (email) usersByEmail.set(email, { uid, email, revoked });
      const roles = normalizeRoleList(d);
      if (uid && roles.includes('teacher') && !revoked && isUserTeacherStatusActive(d)) {
        teachersByUid.set(uid, { uid, email });
      }
    }

    // Count subscribed devices per UID strictly in memory (never expose endpoints/keys/UIDs)
    const subscribedDeviceCountByUid = new Map<string, number>();
    for (const sub of pushSubscriptionDocs) {
      const d = sub.data || {};
      const uid = cleanStr(d.uid || d.userId);
      if (!uid) continue;
      if (d.disabled === true || d.isActive === false) continue;
      const endpoint = cleanStr(d.subscription?.endpoint || d.endpoint);
      if (!endpoint) continue;
      const subPrefs = d.preferences || {};
      if (subPrefs.enabled === false || subPrefs.scheduleReminders === false) continue;
      const userDoc = usersByUid.get(uid);
      const prefs = userDoc?.notificationPreferences || {};
      if (prefs.enabled === false || prefs.scheduleReminders === false) continue;
      subscribedDeviceCountByUid.set(uid, (subscribedDeviceCountByUid.get(uid) || 0) + 1);
    }

    const activeAssignments = normalizeActiveTeacherAssignmentDocs([
      ...teacherAssignmentDocs,
      ...legacyTeacherAssignmentDocs,
    ]);
    for (const a of activeAssignments) {
      if (a.teacherUid && !teachersByUid.has(a.teacherUid)) {
        const userDoc = usersByUid.get(a.teacherUid);
        const email = cleanStr(a.teacherEmail || userDoc?.email).toLowerCase();
        const uRec = email ? usersByEmail.get(email) : undefined;
        const eligibleByUserDoc = userDoc ? isUserTeacherStatusActive(userDoc) : !uRec?.revoked;
        if (eligibleByUserDoc) {
          teachersByUid.set(a.teacherUid, { uid: a.teacherUid, email });
        }
      }
    }

    const inspectLogStatus = (jobKey: string | null | undefined): string => {
      if (!jobKey) return 'not_applicable';
      const rec = existingLogsByKey.get(jobKey);
      if (!rec) return 'none';
      const st = cleanStr(rec.status).toLowerCase();
      if (st === 'failed' && Number(rec.retryCount || 0) >= maxRetryAttempts) return 'expired';
      return st || 'none';
    };

    const isJobBlockedByLog = (jobKey: string | null | undefined): string | null => {
      if (!jobKey) return 'not_applicable';
      const rec = existingLogsByKey.get(jobKey);
      if (!rec) return null;
      const st = cleanStr(rec.status).toLowerCase();
      if (isTerminalSuccessStatus(st)) {
        return rec.coveredByCombinedKey ? 'covered_by_combined' : 'already_sent';
      }
      if (st === 'expired') return 'expired';
      if (st === 'processing' || st === 'claimed') {
        const exp = Number(rec.leaseExpiresAtMs || 0);
        if (!exp || exp > simulatedNowMs) return 'already_processing';
      }
      if (st === 'failed') {
        if (Number(rec.retryCount || 0) >= maxRetryAttempts) return 'expired';
        if (Number(rec.nextRetryAtMs || 0) > simulatedNowMs) return 'retry_backoff';
      }
      return null;
    };

    const sectionsOut: Array<{
      classId: string;
      classKey: string;
      scheduleStatus: 'published' | 'draft';
      hasClassesToday: boolean;
      activeCount: number;
      cancelledCount: number;
      suppressedByCalendar: boolean;
      calendarReason: string | null;
      calendarMessage: string | null;
      firstValidClass: {
        entryId: string;
        subjectName: string;
        subjectCode: string;
        startTime: string;
        startTime12h: string;
        endTime: string;
        room: string;
      } | null;
      calculatedPre30Time12h: string | null;
      morningWindowActive: boolean;
      pre30WindowActive: boolean;
      combinedWindowActive: boolean;
      morningLogStatus: string;
      pre30LogStatus: string;
      combinedLogStatus: string;
      eligibleRecipientCount: number;
      subscribedDeviceCount: number;
      decision: 'would_dispatch' | 'skipped';
      dueJobTypes: string[];
      skipReason: string | null;
    }> = [];

    // Also surface draft-only schedules from `schedules` so admins know why a section is skipped
    const seenDraftClassKeys = new Set<string>();
    for (const doc of schedDocs) {
      const d = doc.data || {};
      const classId = cleanStr(d.classId);
      if (!classId) continue;
      const classKey = cleanScheduleClassKey(classId);
      if (filterKey && classKey !== filterKey) continue;
      if (cleanStr(d.status).toLowerCase() === 'draft' && !seenDraftClassKeys.has(classKey)) {
        seenDraftClassKeys.add(classKey);
        sectionsOut.push({
          classId,
          classKey,
          scheduleStatus: 'draft',
          hasClassesToday: false,
          activeCount: 0,
          cancelledCount: 0,
          suppressedByCalendar: false,
          calendarReason: null,
          calendarMessage: null,
          firstValidClass: null,
          calculatedPre30Time12h: null,
          morningWindowActive: false,
          pre30WindowActive: false,
          combinedWindowActive: false,
          morningLogStatus: 'not_applicable',
          pre30LogStatus: 'not_applicable',
          combinedLogStatus: 'not_applicable',
          eligibleRecipientCount: 0,
          subscribedDeviceCount: 0,
          decision: 'skipped',
          dueJobTypes: [],
          skipReason: 'draft_schedule',
        });
      }
    }

    const overridesByClassKey = new Map<string, ScheduleOverrideItem[]>();
    let totalEligibleRecipientsAcrossDueSections = 0;
    let totalSubscribedDevicesAcrossDueSections = 0;

    for (const sched of publishedSchedules) {
      const classKey = cleanScheduleClassKey(sched.classId);
      if (filterKey && classKey !== filterKey) continue;

      const overrides = buildScheduleOverridesFromDocs({
        classId: sched.classId,
        dateString: karachi.dateString,
        overrideDocs,
        exceptionDocs,
      });
      overridesByClassKey.set(classKey, overrides);
      const sectionScope = sectionScopeByClassKey.get(classKey);
      const evalRes = evaluateSectionScheduleAlertWindows({
        schedule: sched,
        overrides,
        calendarContext: {
          settings: calendarBundle.settings,
          entries: calendarBundle.entries,
          classId: sectionScope?.classId || null,
          className: sectionScope?.className || null,
          sectionId: sectionScope?.sectionId || null,
          sectionName: sectionScope?.sectionName || null,
          assignedClass: sectionScope?.assignedClass || sched.classId,
        },
        nowMs: simulatedNowMs,
      });

      const recipients = resolveRecipientsForScheduleSectionFromSnapshot({
        sectionLabel: sched.classId,
        sectionId: sectionScope?.sectionId || undefined,
        className: sectionScope?.className || undefined,
        sectionName: sectionScope?.sectionName || undefined,
        enrollments: enrollmentDocs,
        usersByUid,
        crAssignments: crAssignmentDocs,
        grAssignments: grAssignmentDocs,
      });
      const subscribedDeviceCount = recipients.reduce(
        (acc, r) => acc + (subscribedDeviceCountByUid.get(cleanStr(r.uid)) || 0),
        0
      );

      if (!evalRes.hasClassesToday) {
        sectionsOut.push({
          classId: sched.classId,
          classKey,
          scheduleStatus: 'published',
          hasClassesToday: false,
          activeCount: 0,
          cancelledCount: evalRes.cancelledCount,
          suppressedByCalendar: Boolean(evalRes.suppressedByCalendar),
          calendarReason: evalRes.calendarDecision?.reasonCode || null,
          calendarMessage: evalRes.calendarDecision?.reasonMessage || null,
          firstValidClass: null,
          calculatedPre30Time12h: null,
          morningWindowActive: false,
          pre30WindowActive: false,
          combinedWindowActive: false,
          morningLogStatus: 'not_applicable',
          pre30LogStatus: 'not_applicable',
          combinedLogStatus: 'not_applicable',
          eligibleRecipientCount: recipients.length,
          subscribedDeviceCount,
          decision: 'skipped',
          dueJobTypes: [],
          skipReason: evalRes.suppressedByCalendar
            ? 'calendar_suppressed'
            : evalRes.cancelledCount > 0
              ? 'all_classes_cancelled'
              : 'no_classes_today',
        });
        continue;
      }

      const isCompanionSent = (companionKey: string | null | undefined, combinedKey: string | null | undefined) => {
        if (!companionKey) return false;
        const rec = existingLogsByKey.get(companionKey);
        if (!rec) return false;
        if (combinedKey && cleanStr(rec.coveredByCombinedKey) === combinedKey) return false;
        return isTerminalSuccessStatus(cleanStr(rec.status));
      };

      const shouldRunCombined =
        Boolean(
          evalRes.combinedJobKey &&
            evalRes.combinedPayload &&
            evalRes.morningJobKey &&
            evalRes.pre30JobKey &&
            evalRes.firstActiveClass
        ) &&
        !isCompanionSent(evalRes.morningJobKey, evalRes.combinedJobKey) &&
        !isCompanionSent(evalRes.pre30JobKey, evalRes.combinedJobKey) &&
        evalRes.combinedWindowActive;

      const dueJobTypes: string[] = [];
      let blockedReason: string | null = null;

      if (shouldRunCombined) {
        const block = isJobBlockedByLog(evalRes.combinedJobKey);
        const morningBlock = isJobBlockedByLog(evalRes.morningJobKey);
        const pre30Block = isJobBlockedByLog(evalRes.pre30JobKey);
        if (!block && !morningBlock && !pre30Block) {
          dueJobTypes.push('section_combined');
        } else {
          blockedReason = block || morningBlock || pre30Block;
        }
      } else {
        if (evalRes.morningWindowActive) {
          const block = isJobBlockedByLog(evalRes.morningJobKey);
          if (!block) dueJobTypes.push('section_morning');
          else blockedReason = blockedReason || block;
        }
        if (evalRes.pre30WindowActive) {
          const block = isJobBlockedByLog(evalRes.pre30JobKey);
          if (!block) dueJobTypes.push('section_pre30');
          else blockedReason = blockedReason || block;
        }
      }

      const decision: 'would_dispatch' | 'skipped' = dueJobTypes.length > 0 ? 'would_dispatch' : 'skipped';
      if (decision === 'would_dispatch') {
        totalEligibleRecipientsAcrossDueSections += recipients.length;
        totalSubscribedDevicesAcrossDueSections += subscribedDeviceCount;
      }

      const firstClass = evalRes.firstActiveClass!;
      sectionsOut.push({
        classId: sched.classId,
        classKey,
        scheduleStatus: 'published',
        hasClassesToday: true,
        activeCount: evalRes.activeCount,
        cancelledCount: evalRes.cancelledCount,
        suppressedByCalendar: false,
        calendarReason: null,
        calendarMessage: null,
        firstValidClass: {
          entryId: firstClass.entryId,
          subjectName: firstClass.subjectName,
          subjectCode: firstClass.subjectCode || firstClass.code || '',
          startTime: firstClass.startTime,
          startTime12h: formatTime12hSafe(firstClass.startTime),
          endTime: firstClass.endTime,
          room: firstClass.room || 'TBA',
        },
        calculatedPre30Time12h: evalRes.pre30TriggerTime12h,
        morningWindowActive: evalRes.morningWindowActive,
        pre30WindowActive: evalRes.pre30WindowActive,
        combinedWindowActive: evalRes.combinedWindowActive,
        morningLogStatus: inspectLogStatus(evalRes.morningJobKey),
        pre30LogStatus: inspectLogStatus(evalRes.pre30JobKey),
        combinedLogStatus: inspectLogStatus(evalRes.combinedJobKey),
        eligibleRecipientCount: recipients.length,
        subscribedDeviceCount,
        decision,
        dueJobTypes,
        skipReason:
          decision === 'would_dispatch'
            ? null
            : blockedReason || 'outside_time_window',
      });
    }

    // Also compute aggregate teacher counts safely (no PII/endpoints)
    let teachersWithClassesToday = 0;
    let teachersDueNowCount = 0;
    for (const teacher of teachersByUid.values()) {
      const teacherEval = evaluateTeacherScheduleAlertWindows({
        teacherUid: teacher.uid,
        teacherEmail: teacher.email,
        teacherAssignments: activeAssignments.filter((a) => a.teacherUid === teacher.uid),
        schedules: publishedSchedules,
        overridesByClassKey,
        calendarContext: {
          settings: calendarBundle.settings,
          entries: calendarBundle.entries,
        },
        sectionScopeByClassKey,
        nowMs: simulatedNowMs,
      });
      if (!teacherEval.hasClassesToday) continue;
      teachersWithClassesToday += 1;
      const isTeacherCompanionSent = (
        companionKey: string | null | undefined,
        combinedKey: string | null | undefined
      ) => {
        if (!companionKey) return false;
        const rec = existingLogsByKey.get(companionKey);
        if (!rec) return false;
        if (combinedKey && cleanStr(rec.coveredByCombinedKey) === combinedKey) return false;
        return isTerminalSuccessStatus(cleanStr(rec.status));
      };
      const shouldTeacherRunCombined =
        Boolean(
          teacherEval.combinedJobKey &&
            teacherEval.morningJobKey &&
            teacherEval.firstActiveClass
        ) &&
        !isTeacherCompanionSent(teacherEval.morningJobKey, teacherEval.combinedJobKey) &&
        !isTeacherCompanionSent(
          teacherEval.firstActiveClass?.pre30JobKey,
          teacherEval.combinedJobKey
        ) &&
        teacherEval.combinedWindowActive;
      const tDue = shouldTeacherRunCombined
        ? !isJobBlockedByLog(teacherEval.combinedJobKey) &&
          !isJobBlockedByLog(teacherEval.morningJobKey) &&
          !isJobBlockedByLog(teacherEval.firstActiveClass?.pre30JobKey)
        : (teacherEval.morningWindowActive && !isJobBlockedByLog(teacherEval.morningJobKey)) ||
          (teacherEval.pre30WindowActive &&
            teacherEval.firstActiveClass &&
            !isJobBlockedByLog(teacherEval.firstActiveClass.pre30JobKey));
      if (tDue) teachersDueNowCount += 1;
    }

    const sectionsDueNowCount = sectionsOut.filter((s) => s.decision === 'would_dispatch').length;
    return {
      success: true,
      dryRun: true,
      sideEffectsExecuted: false,
      simulatedIso: new Date(simulatedNowMs).toISOString(),
      simulatedDateString: karachi.dateString,
      simulatedKarachiTime: karachi.time,
      simulatedKarachiTime12h: formatTime12hSafe(karachi.time),
      weekday: karachi.weekday,
      summary: {
        totalSectionsEvaluated: sectionsOut.length,
        publishedSectionsCount: sectionsOut.filter((s) => s.scheduleStatus === 'published').length,
        draftSectionsCount: sectionsOut.filter((s) => s.scheduleStatus === 'draft').length,
        sectionsDueNowCount,
        sectionsSkippedCount: sectionsOut.length - sectionsDueNowCount,
        totalEligibleRecipientsAcrossDueSections,
        totalSubscribedDevicesAcrossDueSections,
        teachersWithClassesToday,
        teachersDueNowCount,
      },
      sections: sectionsOut,
    };
  }

  /**
   * Read-only sanitized Admin diagnostics aggregating runtime state, today's counts,
   * failed delivery counters, redacted last error, and next upcoming reminder slots.
   */
  async function getSchedulerDiagnostics(idToken: string) {
    const nowMs = getNow();
    const karachi = getKarachiDateTime(new Date(nowMs));
    const karachiMinutes = Number(karachi.time.slice(0, 2)) * 60 + Number(karachi.time.slice(3, 5));
    const snapshot = getHealthSnapshot();

    const wallNowMs = Date.now();
    const diagConfigDocsPromise =
      metadataCacheTtlMs > 0 && cachedConfigDocs && wallNowMs - cachedConfigDocs.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedConfigDocs.docs)
        : listAllDocsPaginated(db, 'scheduleNotificationConfigs', idToken);
    const diagSectionDocsPromise =
      metadataCacheTtlMs > 0 && cachedSectionDocs && wallNowMs - cachedSectionDocs.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedSectionDocs.docs)
        : listAllDocsPaginated(db, 'sections', idToken);
    const diagCalendarBundlePromise =
      metadataCacheTtlMs > 0 && cachedCalendarBundle && wallNowMs - cachedCalendarBundle.fetchedAtMs < metadataCacheTtlMs
        ? Promise.resolve(cachedCalendarBundle.bundle)
        : loadAcademicCalendarBundle(db, idToken);

    const [
      persistedState,
      persistedPlanMeta,
      schedDocs,
      configDocs,
      overrideDocs,
      exceptionDocs,
      sectionDocs,
      schedulerLogDocs,
      calendarBundle,
    ] = await Promise.all([
      db.getDoc('notificationSchedulerState', 'runtime', idToken).catch(() => null),
      db.getDoc('notificationSchedulerState', 'planMeta', idToken).catch(() => null),
      listAllDocsPaginated(db, 'schedules', idToken),
      diagConfigDocsPromise,
      typeof db.queryDocs === 'function'
        ? db
            .queryDocs('scheduleOverrides', [{ field: 'date', op: 'EQUAL', value: karachi.dateString }], idToken, 200)
            .catch(() => [])
        : listAllDocsPaginated(db, 'scheduleOverrides', idToken),
      typeof db.queryDocs === 'function'
        ? db
            .queryDocs(
              'classScheduleExceptions',
              [{ field: 'occurrenceDate', op: 'EQUAL', value: karachi.dateString }],
              idToken,
              200
            )
            .catch(() => [])
        : listAllDocsPaginated(db, 'classScheduleExceptions', idToken),
      diagSectionDocsPromise,
      typeof db.queryDocs === 'function'
        ? db
            .queryDocs(
              'notificationSchedulerLog',
              [{ field: 'dateString', op: 'EQUAL', value: karachi.dateString }],
              idToken,
              500
            )
            .catch(() => [])
        : listAllDocsPaginated(db, 'notificationSchedulerLog', idToken),
      diagCalendarBundlePromise,
    ]);

    const publishedSchedules = await resolveAllPublishedSchedulesFromDocs(schedDocs, configDocs);
    const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);

    let morningNotificationsProcessed = 0;
    let pre30RemindersProcessed = 0;
    let combinedNotificationsProcessed = 0;
    let failedDeliveriesCount = 0;
    let failedJobsCount = 0;
    let pendingJobsCount = 0;
    const logsByKey = new Map<string, Record<string, any>>();

    for (const logDoc of schedulerLogDocs) {
      const d = logDoc.data || {};
      logsByKey.set(logDoc.id, d);
      if (cleanStr(d.dateString) !== karachi.dateString) continue;
      const status = cleanStr(d.status).toLowerCase();
      const jobType = cleanStr(d.jobType).toLowerCase();
      const isCoveredByCombined = Boolean(cleanStr(d.coveredByCombinedKey));

      if (isTerminalSuccessStatus(status)) {
        if (jobType === 'morning_and_pre_30m_combined' || jobType === 'teacher_morning_and_pre_30m_combined') {
          combinedNotificationsProcessed += 1;
        } else if (
          !isCoveredByCombined &&
          (jobType === 'morning_summary' || jobType === 'teacher_morning_summary')
        ) {
          morningNotificationsProcessed += 1;
        } else if (
          !isCoveredByCombined &&
          (jobType === 'pre_30m_first_class' || jobType === 'teacher_pre_30m_class')
        ) {
          pre30RemindersProcessed += 1;
        }
      }

      if (status === 'failed' || status === 'expired') {
        failedJobsCount += 1;
      }
      if (status === 'pending' || status === 'failed') {
        pendingJobsCount += 1;
      }
      const docPushFailed = Number(d.pushFailed || 0);
      if (Number.isFinite(docPushFailed) && docPushFailed > 0) {
        failedDeliveriesCount += docPushFailed;
      }
    }

    // Calculate safely upcoming/active reminder windows for today
    const upcomingReminders: Array<{
      classId: string;
      reminderType: 'morning_summary' | 'pre_30m_first_class';
      triggerTime12h: string;
      triggerMinutes: number;
      status: 'due_now' | 'upcoming';
      subjectName: string;
      subjectCode: string;
      classStartTime12h: string;
    }> = [];

    for (const sched of publishedSchedules) {
      const classKey = cleanScheduleClassKey(sched.classId);
      const overrides = buildScheduleOverridesFromDocs({
        classId: sched.classId,
        dateString: karachi.dateString,
        overrideDocs,
        exceptionDocs,
      });
      const sectionScope = sectionScopeByClassKey.get(classKey);
      const evalRes = evaluateSectionScheduleAlertWindows({
        schedule: sched,
        overrides,
        calendarContext: {
          settings: calendarBundle.settings,
          entries: calendarBundle.entries,
          classId: sectionScope?.classId || null,
          className: sectionScope?.className || null,
          sectionId: sectionScope?.sectionId || null,
          sectionName: sectionScope?.sectionName || null,
          assignedClass: sectionScope?.assignedClass || sched.classId,
        },
        nowMs,
      });

      if (!evalRes.hasClassesToday || !evalRes.firstActiveClass) continue;
      const firstClass = evalRes.firstActiveClass;

      const morningRec = evalRes.morningJobKey ? logsByKey.get(evalRes.morningJobKey) : null;
      const morningDone =
        morningRec &&
        (isTerminalSuccessStatus(cleanStr(morningRec.status)) ||
          cleanStr(morningRec.status).toLowerCase() === 'expired');

      if (!morningDone && karachiMinutes <= (evalRes.morningEndCutoffMinutes ?? SCHEDULE_MORNING_CUTOFF_MINUTES_PKT)) {
        upcomingReminders.push({
          classId: sched.classId,
          reminderType: 'morning_summary',
          triggerTime12h: '7:00 AM',
          triggerMinutes: SCHEDULE_MORNING_SUMMARY_MINUTES_PKT,
          status: evalRes.morningWindowActive ? 'due_now' : 'upcoming',
          subjectName: firstClass.subjectName,
          subjectCode: firstClass.subjectCode || firstClass.code || '',
          classStartTime12h: formatTime12hSafe(firstClass.startTime),
        });
      }

      const pre30Rec = evalRes.pre30JobKey ? logsByKey.get(evalRes.pre30JobKey) : null;
      const pre30Done =
        pre30Rec &&
        (isTerminalSuccessStatus(cleanStr(pre30Rec.status)) ||
          cleanStr(pre30Rec.status).toLowerCase() === 'expired');

      const [hh, mm] = cleanStr(firstClass.startTime).split(':').map(Number);
      const firstStartMinutes = Number.isFinite(hh) && Number.isFinite(mm) ? hh * 60 + mm : 0;
      const pre30TriggerMinutes = Math.max(0, firstStartMinutes - 30);

      if (!pre30Done && karachiMinutes < firstStartMinutes) {
        upcomingReminders.push({
          classId: sched.classId,
          reminderType: 'pre_30m_first_class',
          triggerTime12h: evalRes.pre30TriggerTime12h || formatTime12hSafe(firstClass.startTime),
          triggerMinutes: pre30TriggerMinutes,
          status: evalRes.pre30WindowActive ? 'due_now' : 'upcoming',
          subjectName: firstClass.subjectName,
          subjectCode: firstClass.subjectCode || firstClass.code || '',
          classStartTime12h: formatTime12hSafe(firstClass.startTime),
        });
      }
    }

    upcomingReminders.sort((a, b) => a.triggerMinutes - b.triggerMinutes);

    const lastSuccessfulTickAt =
      snapshot.lastSuccessfulSchedulerTickAt ||
      (typeof persistedState?.lastSuccessfulSchedulerTickAt === 'string'
        ? persistedState.lastSuccessfulSchedulerTickAt
        : null);
    const lastTickStatus =
      snapshot.lastSchedulerTickStatus !== 'idle'
        ? snapshot.lastSchedulerTickStatus
        : cleanStr(persistedState?.lastSchedulerTickStatus) || 'idle';
    const lastDurationMs =
      snapshot.lastSchedulerProcessingDurationMs ??
      (typeof persistedState?.lastSchedulerProcessingDurationMs === 'number'
        ? persistedState.lastSchedulerProcessingDurationMs
        : null);

    const lastError =
      snapshot.lastSchedulerErrorStage || snapshot.lastSchedulerErrorCode
        ? {
            stage: snapshot.lastSchedulerErrorStage,
            code: snapshot.lastSchedulerErrorCode,
            correlationId: snapshot.lastSchedulerCorrelationId,
          }
        : null;

    return {
      success: true,
      dateString: karachi.dateString,
      karachiTime: karachi.time,
      karachiTime12h: formatTime12hSafe(karachi.time),
      schedulerMode: snapshot.schedulerMode,
      schedulerAuthMode: snapshot.schedulerAuthMode,
      schedulerAuthConfigured: snapshot.schedulerAuthConfigured,
      cronSecretConfigured: snapshot.schedulerAuthConfigured,
      vapidConfigured: isPushVapidConfigured(),
      hasAdminDb: options.hasAdminDb !== false,
      lastSuccessfulSchedulerTickAt: lastSuccessfulTickAt,
      lastSchedulerTickStatus: lastTickStatus,
      pendingSchedulerWorkCount: Math.max(snapshot.pendingSchedulerWorkCount, pendingJobsCount),
      lastSchedulerProcessingDurationMs: lastDurationMs,
      lastError,
      todayCounts: {
        morningNotificationsProcessed,
        pre30RemindersProcessed,
        combinedNotificationsProcessed,
        failedDeliveriesCount,
        failedJobsCount,
      },
      publishedSectionsCount: publishedSchedules.length,
      upcomingReminders: upcomingReminders.slice(0, 40),
      planQueueEnabled: enablePlanQueue,
      planHorizonDays,
      planMeta: persistedPlanMeta
        ? {
            builtForDate: cleanStr(persistedPlanMeta.builtForDate) || null,
            horizonDays: Number(persistedPlanMeta.horizonDays || planHorizonDays),
            horizonEndDate: cleanStr(persistedPlanMeta.horizonEndDate) || null,
            sectionPlanCount: Number(persistedPlanMeta.sectionPlanCount || 0),
            teacherPlanCount: Number(persistedPlanMeta.teacherPlanCount || 0),
            sectionIndexCount: Number(persistedPlanMeta.sectionIndexCount || 0),
            updatedAt: cleanStr(persistedPlanMeta.updatedAt) || null,
          }
        : null,
      lastTickReadMetrics,
      readBudget: readBudgetTracker.getSnapshot(karachi.dateString),
    };
  }

  // 5. Admin-only Scheduler Diagnostics (never exposes secrets, push endpoints, or tokens)
  router.get('/scheduler/diagnostics', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const isAdmin = await isCallerMasterAdmin(caller);
      if (!isAdmin) {
        res.status(403).json({
          error: 'Only Master Administrators can view scheduler diagnostics.',
          code: 'FORBIDDEN',
        });
        return;
      }

      const diagnostics = await getSchedulerDiagnostics(caller.idToken);
      res.json(diagnostics);
    } catch (err: any) {
      const safeErr = sanitizeSchedulerError(err, [cleanStr(options.cronSecret)]);
      res.status(500).json({
        error: 'Failed to load scheduler diagnostics.',
        code: safeErr.code,
      });
    }
  });

  // 6. Admin-only Scheduler Dry Run / Simulation (read-only; sends 0 pushes and writes 0 docs)
  router.post('/scheduler/simulate', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const isAdmin = await isCallerMasterAdmin(caller);
      if (!isAdmin) {
        res.status(403).json({
          error: 'Only Master Administrators can execute scheduler simulations.',
          code: 'FORBIDDEN',
        });
        return;
      }

      const simResult = await runSchedulerSimulation(caller.idToken, {
        simulatedNowIso: cleanStr(req.body?.simulatedNowIso) || null,
        date: cleanStr(req.body?.date) || null,
        time: cleanStr(req.body?.time) || null,
        sectionKey: cleanStr(req.body?.sectionKey || req.body?.classId) || null,
      });
      res.json(simResult);
    } catch (err: any) {
      if (err?.statusCode === 400) {
        res.status(400).json({ error: err.message, code: err.code || 'INVALID_SIMULATION_TIME' });
        return;
      }
      const safeErr = sanitizeSchedulerError(err, [cleanStr(options.cronSecret)]);
      res.status(500).json({
        error: 'Scheduler simulation failed.',
        code: safeErr.code,
      });
    }
  });

  // 7. Admin-only Bounded Plan Horizon & Recipient Index Rebuild
  router.post('/scheduler/rebuild-plans', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }
    try {
      const isAdmin = await isCallerMasterAdmin(caller);
      if (!isAdmin) {
        res.status(403).json({
          error: 'Only Master Administrators can rebuild daily notification plans.',
          code: 'FORBIDDEN',
        });
        return;
      }
      invalidateMetadataCache();
      const result = await rebuildAllDailyPlans(caller.idToken);
      res.json({ success: true, ...result });
    } catch (err: any) {
      const safeErr = sanitizeSchedulerError(err, [cleanStr(options.cronSecret)]);
      res.status(500).json({
        error: 'Failed to rebuild notification daily plans.',
        code: safeErr.code,
      });
    }
  });

  // 8. Targeted Section Recipient Index Sync (Master Admin / Teacher / CR / GR)
  router.post('/sync-recipient-index', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }
    try {
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      const roles = normalizeRoleList(userDoc);
      const isAdmin = await isCallerMasterAdmin(caller);
      const isTeacher =
        roles.includes('teacher') && cleanStr(userDoc?.teacherStatus).toLowerCase() !== 'revoked';
      const isRep =
        (roles.includes('cr') && cleanStr(userDoc?.crStatus).toLowerCase() !== 'revoked') ||
        (roles.includes('gr') && cleanStr(userDoc?.grStatus).toLowerCase() !== 'revoked');
      if (!isAdmin && !isTeacher && !isRep) {
        res.status(403).json({ error: 'Insufficient permissions to sync recipient index.', code: 'FORBIDDEN' });
        return;
      }
      const sectionLabel = cleanStr(req.body?.sectionLabel || req.body?.classId || req.body?.assignedClass);
      if (!sectionLabel) {
        res.status(400).json({ error: 'sectionLabel or classId is required.', code: 'INVALID_REQUEST' });
        return;
      }
      const indexDoc = await syncSectionRecipientIndex(sectionLabel, caller.idToken);
      res.json({
        success: true,
        classKey: indexDoc.classKey,
        eligibleCount: indexDoc.eligibleCount,
        subscribedCount: indexDoc.subscribedCount,
        updatedAt: indexDoc.updatedAt,
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'scheduleNotifications.syncRecipientIndex',
        fallbackStatus: 500,
        fallbackCode: 'SYNC_RECIPIENT_INDEX_FAILED',
        fallbackMessage: 'Failed to sync section notification index.',
      });
    }
  });

  // 9. Unread 24-Hour Catch-Up Endpoint for Offline-to-Online Reconnect OS Alert Replay
  router.get('/missed-unread', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      const userStatus = cleanStr(userDoc?.status || 'active').toLowerCase();
      if (userDoc && (userStatus === 'suspended' || userStatus === 'deleted' || userDoc.isDeleted === true)) {
        res.status(403).json({
          error: 'Suspended or inactive accounts cannot fetch missed notifications.',
          code: 'ACCOUNT_SUSPENDED',
        });
        return;
      }

      const nowMs = getNow();
      const lookbackHours = 24;
      const defaultCutoffMs = nowMs - lookbackHours * 60 * 60 * 1000;
      const rawSinceMs = Number(req.query?.sinceMs);
      const effectiveCutoffMs =
        Number.isFinite(rawSinceMs) && rawSinceMs > defaultCutoffMs && rawSinceMs <= nowMs
          ? Math.floor(rawSinceMs)
          : defaultCutoffMs;

      let rawNotifications: Array<{ id: string; data: Record<string, any> }> = [];
      if (typeof db.queryDocs === 'function') {
        try {
          rawNotifications = await db.queryDocs(
            'notifications',
            [{ field: 'recipientUid', op: 'EQUAL', value: caller.uid }],
            caller.idToken,
            60,
            { orderBy: { field: 'timestamp', direction: 'desc' } }
          );
        } catch {
          rawNotifications = await db.queryDocs(
            'notifications',
            [{ field: 'recipientUid', op: 'EQUAL', value: caller.uid }],
            caller.idToken,
            100
          );
        }
      } else {
        rawNotifications = (await db.listDocs('notifications', caller.idToken, 200)).filter(
          (doc) => cleanStr(doc.data?.recipientUid) === caller.uid
        );
      }

      const mapDocCategoryToPwa = (
        rawCategory: unknown,
        rawEventType: unknown
      ): PwaNotificationCategory => {
        const cat = cleanStr(rawCategory).toLowerCase();
        const evt = cleanStr(rawEventType).toLowerCase();
        if (cat === 'assignment' || cat === 'assignments') return 'assignments';
        if (cat === 'marks') return 'marks';
        if (cat === 'attendance') return 'attendance';
        if (
          cat === 'cancellations' ||
          evt.includes('cancel') ||
          evt.includes('restore')
        ) {
          return 'cancellations';
        }
        return 'scheduleReminders';
      };

      const resolveActionUrl = (data: Record<string, any>): string => {
        const tab = cleanStr(data?.actionTarget?.tab).toLowerCase();
        if (tab === 'assignments') return sanitizeNotificationTargetUrl('/assignments');
        if (tab === 'progress' || tab === 'marks') return sanitizeNotificationTargetUrl('/progress');
        if (tab === 'schedule') return sanitizeNotificationTargetUrl('/schedule');
        if (tab === 'home') return sanitizeNotificationTargetUrl('/home');
        if (typeof data?.url === 'string' && data.url.trim()) {
          return sanitizeNotificationTargetUrl(data.url);
        }
        return '/home';
      };

      const items: Array<{
        notificationId: string;
        eventId: string;
        category: PwaNotificationCategory;
        eventType: string;
        title: string;
        body: string;
        url: string;
        timestamp: string;
        timestampMs: number;
      }> = [];

      for (const row of rawNotifications) {
        const data = row?.data;
        if (!row?.id || !data) continue;
        if (cleanStr(data.recipientUid) !== caller.uid) continue;
        if (data.read === true) continue;

        const tsStr = cleanStr(data.timestamp || data.createdAt);
        if (!tsStr) continue;
        const tsMs = Date.parse(tsStr);
        if (Number.isNaN(tsMs) || tsMs < effectiveCutoffMs || tsMs > nowMs + 60_000) {
          continue;
        }

        const eventType = cleanStr(data.eventType || data.sourceType || 'update');
        const eventId = cleanStr(data.sourceId || data.exceptionId || row.id) || row.id;
        items.push({
          notificationId: row.id,
          eventId,
          category: mapDocCategoryToPwa(data.category, eventType),
          eventType,
          title: cleanStr(data.title || 'AWKUM ClassHub').slice(0, 120),
          body: cleanStr(data.message || data.body || 'You have a new class update.').slice(0, 260),
          url: resolveActionUrl(data),
          timestamp: tsStr,
          timestampMs: tsMs,
        });
      }

      // Deliver chronologically oldest-missed -> newest-missed, capped safely to 25 items
      items.sort((a, b) => a.timestampMs - b.timestampMs);
      const bounded = items.slice(-25);

      res.json({
        success: true,
        lookbackHours,
        windowStartIso: new Date(effectiveCutoffMs).toISOString(),
        count: bounded.length,
        notifications: bounded,
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'scheduleNotifications.missedUnread',
        fallbackStatus: 500,
        fallbackCode: 'MISSED_NOTIFICATIONS_FETCH_FAILED',
        fallbackMessage: 'Failed to load unread notifications from the last 24 hours.',
      });
    }
  });

  function startBackgroundTicker(intervalMs = 60_000): () => void {
    const timer = setInterval(() => {
      void runSchedulerTick('').catch((err) => {
        console.warn('[Schedule Notification Ticker] Tick notice:', err?.message || err);
      });
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  }

  return {
    router,
    runSchedulerTick,
    runSchedulerSimulation,
    getSchedulerDiagnostics,
    startBackgroundTicker,
    getHealthSnapshot,
    invalidateMetadataCache,
    rebuildAllDailyPlans,
    regeneratePlansForSection,
    regeneratePlansForCalendarChange,
    regeneratePlansForScheduleException,
    regeneratePlansForTeacherChange,
    purgePlansForDeletedScope,
    syncSectionRecipientIndex,
    syncUserPushStateInSectionIndex,
    enqueueUserPushIndexSync,
    flushPendingPushIndexSyncs,
    drainPendingPushIndexSyncs,
    getPushIndexMaintainerStats: () => pushIndexMaintainer.getStats(),
    getReadBudgetSnapshot: (dateString?: string) =>
      readBudgetTracker.getSnapshot(dateString || getKarachiDateTime(new Date(getNow())).dateString),
    getLastTickReadMetrics: () => lastTickReadMetrics,
    mirrorSchedule: (schedule: RecurringSchedule) => {
      if (schedule?.classId && schedule.status !== 'draft') {
        mirroredSchedulesByClassKey.set(cleanScheduleClassKey(schedule.classId), schedule);
      }
    },
  };
}
