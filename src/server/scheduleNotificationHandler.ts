/**
 * Unified Notification Fan-Out & Automated Asia/Karachi (PKT) Schedule Reminder Engine
 *
 * Mounted at `/api/notifications` in `server.ts`.
 * Provides:
 * - POST /api/notifications/sync-schedule    (mirrors published timetable metadata for background alerts)
 * - POST /api/notifications/student-sync     (evaluates 7:30 AM PKT summary & T-30m first-class alert for caller)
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
  authorizeAndResolveAnnouncementRecipients,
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
} from '../lib/scheduleEngine';
import { type AcademicCalendarTargetScope } from '../lib/academicCalendarPolicy';
import { loadAcademicCalendarBundle } from './academicCalendarHandler';
import { PwaNotificationCategory } from '../lib/pwaNotificationService';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';
import { type AnnouncementGenderTarget } from '../data/adminData';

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

export interface SchedulerHealthSnapshot {
  schedulerMode: 'external_cron_job';
  schedulerAuthMode: string;
  schedulerAuthConfigured: boolean;
  clientPollingAuthoritative: false;
  lastSuccessfulSchedulerTickAt: string | null;
  lastSchedulerTickStatus: 'idle' | 'ok' | 'partial_backlog' | 'error';
  pendingSchedulerWorkCount: number;
  lastSchedulerProcessingDurationMs: number | null;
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
  onLog?: (entry: Record<string, any>) => void;
  sendNotificationFn?: PushSendFn;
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

  const mirroredSchedulesByClassKey = new Map<string, RecurringSchedule>();
  const localTeacherReminderCooldowns = new Map<string, number>();
  const tickRateLimitHits = new Map<string, number[]>();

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
  };

  function emitStructuredLog(event: string, fields: Record<string, any>) {
    const safeEntry = {
      component: 'notification_scheduler',
      event,
      timestamp: new Date(getNow()).toISOString(),
      ...fields,
    };
    if (options.onLog) {
      options.onLog(safeEntry);
      return;
    }
    if (process.env.NODE_ENV !== 'test') {
      console.info(JSON.stringify(safeEntry));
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
  }): Promise<ClaimJobResult> {
    const { claimDocs, nowMs, leaseOwnerId, idToken } = params;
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

    if (typeof db.runTransaction === 'function') {
      return db.runTransaction(idToken, async (tx) =>
        evaluateAndApply(
          (key) => tx.getDoc('notificationSchedulerLog', key),
          (key, data) => tx.setDoc('notificationSchedulerLog', key, data)
        )
      );
    }

    return evaluateAndApply(
      (key) => db.getDoc('notificationSchedulerLog', key, idToken).catch(() => null),
      (key, data) => db.setDoc('notificationSchedulerLog', key, data, idToken)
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
  }): Promise<void> {
    const nowIso = new Date(params.nowMs).toISOString();
    const targets =
      params.status === 'accepted_by_push_service' ? params.claimDocs : [params.claimDocs[0]];
    for (const entry of targets) {
      const existing = await db.getDoc('notificationSchedulerLog', entry.key, params.idToken).catch(() => null);
      await db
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

  async function runSchedulerTick(idToken = ''): Promise<SchedulerTickSummary> {
    const wallStartMs = Date.now();
    const nowMs = getNow();
    const nowIso = new Date(nowMs).toISOString();
    const karachi = getKarachiDateTime(new Date(nowMs));
    const tickRunId = `tick_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
    const deadlineWallMs = wallStartMs + maxProcessingMs;

    emitStructuredLog('scheduler_tick_start', {
      tickRunId,
      dateString: karachi.dateString,
      karachiTime: karachi.time,
      maxProcessingMs,
      maxJobsPerTick,
      maxDevicesPerTick,
    });

    try {
      // Load authoritative collections ONCE per tick with full Firestore pagination (no 500/1000 truncation)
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
        calendarBundle,
      ] = await Promise.all([
        db.listDocs('schedules', idToken, Number.MAX_SAFE_INTEGER),
        listAllDocsPaginated(db, 'scheduleNotificationConfigs', idToken),
        listAllDocsPaginated(db, 'scheduleOverrides', idToken),
        listAllDocsPaginated(db, 'classScheduleExceptions', idToken),
        listAllDocsPaginated(db, 'subjectTeacherAssignments', idToken),
        listAllDocsPaginated(db, 'teacherAssignments', idToken),
        db.listDocs('users', idToken, Number.MAX_SAFE_INTEGER),
        listAllDocsPaginated(db, 'sections', idToken),
        listAllDocsPaginated(db, 'studentEnrollments', idToken),
        listAllDocsPaginated(db, 'crAssignments', idToken),
        listAllDocsPaginated(db, 'grAssignments', idToken),
        db.listDocs('notificationSchedulerLog', idToken, Number.MAX_SAFE_INTEGER),
        loadAcademicCalendarBundle(db, idToken),
      ]);

      const schedules = await resolveAllPublishedSchedulesFromDocs(schedDocs, configDocs);
      const sectionScopeByClassKey = buildSectionScopeByClassKey(sectionDocs);

      // Build shared in-memory user maps once per tick
      const usersByUid = new Map<string, Record<string, any>>();
      const usersByEmail = new Map<string, { uid: string; email: string; revoked: boolean }>();
      const teachersByUid = new Map<string, { uid: string; email: string }>();

      for (const u of userDocs) {
        const d = u.data || {};
        const uid = cleanStr(d.uid || u.id);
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
        const roles = normalizeRoleList(d);
        if (uid && roles.includes('teacher') && !revoked && isUserTeacherStatusActive(d)) {
          teachersByUid.set(uid, { uid, email });
        }
      }

      // Expire stale previous-day unfinished jobs in notificationSchedulerLog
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

      for (const sched of schedules) {
        for (const item of sched.items || []) {
          const itemUid = cleanStr(item.teacherUid);
          const itemEmail = cleanStr(item.teacherEmail).toLowerCase();
          if (itemUid && !teachersByUid.has(itemUid)) {
            const userDoc = usersByUid.get(itemUid);
            const uRec = itemEmail ? usersByEmail.get(itemEmail) : undefined;
            const eligible = userDoc ? isAccountEligible(userDoc) && cleanStr(userDoc.teacherStatus).toLowerCase() !== 'revoked' : !uRec?.revoked;
            if (eligible) {
              teachersByUid.set(itemUid, { uid: itemUid, email: itemEmail || cleanStr(userDoc?.email).toLowerCase() });
            }
          } else if (!itemUid && itemEmail) {
            const uRec = usersByEmail.get(itemEmail);
            if (uRec && uRec.uid && !uRec.revoked && !teachersByUid.has(uRec.uid)) {
              teachersByUid.set(uRec.uid, { uid: uRec.uid, email: uRec.email });
            }
          }
        }
      }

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

      let skippedNoClasses = 0;
      const details: SchedulerTickSummary['details'] = [];
      const teacherDetails: SchedulerTickSummary['teacherDetails'] = [];
      const overridesByClassKey = new Map<string, ScheduleOverrideItem[]>();
      const candidateJobs: SchedulerDispatchJob[] = [];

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
          (evalRes.combinedWindowActive || hasResumableSameDayJob(evalRes.combinedJobKey));

        if (shouldRunCombined) {
          const firstClass = evalRes.firstActiveClass!;
          candidateJobs.push({
            kind: 'section_combined',
            primaryKey: evalRes.combinedJobKey!,
            claimDocs: [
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
            ],
            dateString: evalRes.dateString,
            sectionLabel: sched.classId,
            classKey: evalRes.classKey,
            classId: sectionScope?.classId || null,
            sectionId: sectionScope?.sectionId || null,
            docIdPrefix: `sched_combined_${evalRes.classKey}_${evalRes.dateString}_${safeIdSegment(firstClass.entryId)}`,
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
        } else {
          if (
            evalRes.morningJobKey &&
            evalRes.morningPayload &&
            (evalRes.morningWindowActive || hasResumableSameDayJob(evalRes.morningJobKey))
          ) {
            candidateJobs.push({
              kind: 'section_morning',
              primaryKey: evalRes.morningJobKey,
              claimDocs: [
                {
                  key: evalRes.morningJobKey,
                  doc: {
                    jobType: 'morning_summary',
                    classId: sched.classId,
                    classKey: evalRes.classKey,
                    dateString: evalRes.dateString,
                  },
                },
              ],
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

          if (
            evalRes.pre30JobKey &&
            evalRes.pre30Payload &&
            evalRes.firstActiveClass &&
            (evalRes.pre30WindowActive || hasResumableSameDayJob(evalRes.pre30JobKey))
          ) {
            const firstClass = evalRes.firstActiveClass;
            candidateJobs.push({
              kind: 'section_pre30',
              primaryKey: evalRes.pre30JobKey,
              claimDocs: [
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
              ],
              dateString: evalRes.dateString,
              sectionLabel: sched.classId,
              classKey: evalRes.classKey,
              classId: sectionScope?.classId || null,
              sectionId: sectionScope?.sectionId || null,
              docIdPrefix: `sched_pre30_${evalRes.classKey}_${evalRes.dateString}_${firstClass.entryId}`,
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

      // 2. Evaluate all active Teachers (7:30 AM PKT morning summary + first-valid-class-only T-30m + combined)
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
        teacherDetails.push(tDetail);

        const safeTeacherUid = safeIdSegment(teacher.uid);
        const teacherRecipients = () => [{ uid: teacher.uid, email: teacher.email || undefined, role: 'teacher' }];

        const shouldRunTeacherCombined =
          Boolean(
            teacherEval.combinedJobKey &&
              teacherEval.combinedPayload &&
              teacherEval.morningJobKey &&
              teacherEval.firstActiveClass
          ) &&
          (teacherEval.combinedWindowActive || hasResumableSameDayJob(teacherEval.combinedJobKey));

        if (shouldRunTeacherCombined) {
          const firstClass = teacherEval.firstActiveClass!;
          candidateJobs.push({
            kind: 'teacher_combined',
            primaryKey: teacherEval.combinedJobKey!,
            claimDocs: [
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
            ],
            dateString: teacherEval.dateString,
            sectionLabel: firstClass.sectionLabel,
            classKey: firstClass.classKey,
            teacherUid: teacher.uid,
            docIdPrefix: `teacher_sched_combined_${safeTeacherUid}_${teacherEval.dateString}_${safeIdSegment(firstClass.occurrence.entryId)}`,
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
        } else {
          if (
            teacherEval.morningJobKey &&
            teacherEval.morningPayload &&
            (teacherEval.morningWindowActive || hasResumableSameDayJob(teacherEval.morningJobKey))
          ) {
            candidateJobs.push({
              kind: 'teacher_morning',
              primaryKey: teacherEval.morningJobKey,
              claimDocs: [
                {
                  key: teacherEval.morningJobKey,
                  doc: {
                    jobType: 'teacher_morning_summary',
                    teacherUid: teacher.uid,
                    dateString: teacherEval.dateString,
                    activeCount: teacherEval.activeCount,
                  },
                },
              ],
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
            candidateJobs.push({
              kind: 'teacher_pre30',
              primaryKey: dueClass.pre30JobKey,
              claimDocs: [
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
              ],
              dateString: teacherEval.dateString,
              sectionLabel: dueClass.sectionLabel,
              classKey: dueClass.classKey,
              teacherUid: teacher.uid,
              docIdPrefix: `teacher_sched_pre30_${safeTeacherUid}_${dueClass.classKey}_${teacherEval.dateString}_${safeIdSegment(dueClass.occurrence.entryId)}`,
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

      // 3. Execute bounded batch of due jobs within the 20s budget (no detached background promises)
      let morningAlertsTriggered = 0;
      let pre30AlertsTriggered = 0;
      let combinedAlertsTriggered = 0;
      let teacherMorningAlertsTriggered = 0;
      let teacherPre30AlertsTriggered = 0;
      let teacherCombinedAlertsTriggered = 0;
      let skippedAlreadySent = 0;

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
      };

      // Persist aggregate non-sensitive scheduler runtime snapshot for multi-instance health visibility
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
        .catch(() => {});

      emitStructuredLog('scheduler_tick_complete', {
        tickRunId,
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
      });

      const detailsTruncated =
        details.length > MAX_RESPONSE_DETAIL_ITEMS || teacherDetails.length > MAX_RESPONSE_DETAIL_ITEMS;

      return {
        success: true,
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
      };
    } catch (err: any) {
      const processingDurationMs = Math.max(0, Date.now() - wallStartMs);
      healthSnapshot = {
        ...getHealthSnapshot(),
        lastSchedulerTickStatus: 'error',
        lastSchedulerProcessingDurationMs: processingDurationMs,
      };
      emitStructuredLog('scheduler_tick_error', {
        tickRunId,
        dateString: karachi.dateString,
        karachiTime: karachi.time,
        processingDurationMs,
        errorCode: cleanStr(err?.code) || 'SCHEDULER_TICK_ERROR',
      });
      throw err;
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
      const isAdmin = isMasterAdminEmailPolicy(caller.email) || roles.includes('admin') || roles.includes('master_admin');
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

      const rawSchedule = req.body?.schedule;
      const classId = cleanStr(rawSchedule?.classId);
      if (!classId || !Array.isArray(rawSchedule?.items)) {
        res.status(400).json({ error: 'Valid schedule with classId and items is required.' });
        return;
      }

      const classKey = cleanScheduleClassKey(classId);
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
        )
        .catch(() => {});

      res.json({ success: true, classKey });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to sync schedule alert config.' });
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
      const assignedClass = cleanStr(req.body?.classId || req.body?.assignedClass || userDoc?.assignedClass);
      const sectionId = cleanStr(req.body?.sectionId || userDoc?.sectionId);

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
        listAllDocsPaginated(db, 'scheduleOverrides', caller.idToken),
        listAllDocsPaginated(db, 'classScheduleExceptions', caller.idToken),
        listAllDocsPaginated(db, 'sections', caller.idToken),
        loadAcademicCalendarBundle(db, caller.idToken),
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
      const combinedDocId = `sched_combined_${evalRes.classKey}_${evalRes.dateString}_${safeIdSegment(evalRes.firstActiveClass.entryId)}_${safeUid}`;
      const morningDocId = `sched_morning_${evalRes.classKey}_${evalRes.dateString}_${safeUid}`;
      const pre30DocId = `sched_pre30_${evalRes.classKey}_${evalRes.dateString}_${safeIdSegment(evalRes.firstActiveClass.entryId)}_${safeUid}`;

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
      res.status(500).json({ error: err?.message || 'Schedule alert status check failed.' });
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
      const isAdmin =
        isMasterAdminEmailPolicy(caller.email) || roles.includes('admin') || roles.includes('master_admin');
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
          listAllDocsPaginated(db, 'scheduleOverrides', caller.idToken),
          listAllDocsPaginated(db, 'classScheduleExceptions', caller.idToken),
          listAllDocsPaginated(db, 'subjectTeacherAssignments', caller.idToken),
          listAllDocsPaginated(db, 'sections', caller.idToken),
          loadAcademicCalendarBundle(db, caller.idToken),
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
        ? `teacher_sched_combined_${safeUid}_${evalRes.dateString}_${safeIdSegment(firstClass.occurrence.entryId)}_${safeUid}`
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
      for (const dueClass of evalRes.duePre30Classes) {
        const pre30DocId = `teacher_sched_pre30_${safeUid}_${dueClass.classKey}_${evalRes.dateString}_${safeIdSegment(dueClass.occurrence.entryId)}_${safeUid}`;
        const existingPre30 =
          existingCombined ||
          (await db.getDoc('notifications', pre30DocId, caller.idToken).catch(() => null));
        if (existingPre30) {
          pre30AlreadySentCount += 1;
        }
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
      res.status(500).json({ error: err?.message || 'Teacher schedule alert status check failed.' });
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
        db.listDocs('crAssignments', caller.idToken, 300).catch(() => []),
        db.listDocs('grAssignments', caller.idToken, 300).catch(() => []),
      ]);

      const roles = normalizeRoleList(userDoc);
      const isAdmin =
        isMasterAdminEmailPolicy(caller.email) || roles.includes('admin') || roles.includes('master_admin');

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
      const [schedDocDirect, allSchedDocs, allConfigDocs, teacherAssignmentDocs, subjectDocs, userDocs] =
        await Promise.all([
          db.getDoc('schedules', `schedule_${classKey}`, caller.idToken).catch(() => null),
          db.listDocs('schedules', caller.idToken, 200).catch(() => []),
          db.listDocs('scheduleNotificationConfigs', caller.idToken, 200).catch(() => []),
          db.listDocs('subjectTeacherAssignments', caller.idToken, 500).catch(() => []),
          db.listDocs('subjects', caller.idToken, 500).catch(() => []),
          db.listDocs('users', caller.idToken, 1000).catch(() => []),
        ]);

      const matchedSchedFromList =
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
      const activeAssignments = normalizeActiveTeacherAssignmentDocs(teacherAssignmentDocs);
      const usersByUid = new Map<string, Record<string, any>>();
      const usersByEmail = new Map<string, Record<string, any>>();
      for (const u of userDocs) {
        const d = u.data || {};
        const uid = cleanStr(d.uid || u.id);
        const em = cleanStr(d.email).toLowerCase();
        if (uid) usersByUid.set(uid, { ...d, uid });
        if (em) usersByEmail.set(em, { ...d, uid });
      }

      let resolvedTeacherUid = cleanStr(matchedEntry?.teacherUid || hintedTeacherUid);
      let resolvedTeacherEmail = cleanStr(matchedEntry?.teacherEmail || hintedTeacherEmail).toLowerCase();
      let resolvedTeacherName = cleanStr(matchedEntry?.teacherName || hintedTeacherName);

      // Lookup active subjectTeacherAssignment for this exact section + subject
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

      // Fallback to subjects collection record if still unresolved
      if (!resolvedTeacherUid || !resolvedTeacherEmail) {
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
        if (matchedSubjectDoc?.data) {
          if (!resolvedTeacherUid) resolvedTeacherUid = cleanStr(matchedSubjectDoc.data.teacherUid);
          if (!resolvedTeacherEmail) {
            resolvedTeacherEmail = cleanStr(matchedSubjectDoc.data.teacherEmail).toLowerCase();
          }
          if (!resolvedTeacherName) {
            resolvedTeacherName = cleanStr(matchedSubjectDoc.data.teacherName || matchedSubjectDoc.data.teacher);
          }
        }
      }

      // Hydrate missing UID/email/name from authoritative users collection
      if (!resolvedTeacherUid && resolvedTeacherEmail) {
        const u = usersByEmail.get(resolvedTeacherEmail);
        if (u?.uid) resolvedTeacherUid = cleanStr(u.uid);
      }
      if (resolvedTeacherUid) {
        const u = usersByUid.get(resolvedTeacherUid);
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
      res.status(500).json({ error: err?.message || 'Failed to notify teacher.' });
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
          'announcements',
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
      const targetGender: AnnouncementGenderTarget =
        rawGender === 'male' || rawGender === 'female' ? rawGender : 'all';

      const isAnnouncement =
        category === 'announcements' || eventType === 'announcement_published';

      let recipients: Array<{ uid: string; email?: string; role?: string }> = [];
      let classId: string | null = null;
      let sectionId: string | null = null;
      let targetClass: string | null = null;
      let senderRole: string | undefined;

      if (isAnnouncement) {
        const resolution = await authorizeAndResolveAnnouncementRecipients({
          db,
          caller,
          userDoc,
          requestedAudienceRoles: audienceRoles,
          requestedTeacherAudienceMode: cleanStr(req.body?.teacherAudienceMode) || null,
          requestedClassId: cleanStr(req.body?.classId) || null,
          requestedSectionId: cleanStr(req.body?.sectionId) || null,
          requestedTargetClass: cleanStr(req.body?.targetClass) || null,
          requestedSubjectId: cleanStr(req.body?.subjectId) || null,
          requestedRecipientUids: explicitRecipientUids,
          targetGender,
          excludeAuthor: true,
        });

        if (!resolution.ok) {
          res.status(resolution.statusCode).json({
            error: resolution.error,
            code: resolution.code,
          });
          return;
        }

        senderRole = resolution.senderRole;
        recipients = resolution.recipients;
        classId = resolution.effectiveScope.classId;
        sectionId = resolution.effectiveScope.sectionId;
        targetClass = resolution.effectiveScope.targetClass;
      } else {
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

        classId = scopeVerdict.effectiveClassId;
        sectionId = scopeVerdict.effectiveSectionId;
        targetClass = scopeVerdict.effectiveTargetClass;

        recipients = await resolveAuthoritativeSystemEventRecipients({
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
      }

      const announcementId = cleanStr(req.body?.announcementId) || (isAnnouncement ? eventId : null);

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
        announcementId,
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
        ...(senderRole ? { senderRole } : {}),
        ...result,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Broadcast notification failed.' });
    }
  });

  // 4. Protected external cron-job.org scheduler tick (X-Cron-Secret ONLY; no query secrets; no Firebase ID token alone)
  router.post('/scheduler/tick', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
      if (!checkTickRateLimit(clientIp, Date.now())) {
        res.status(429).json({
          error: 'Too many scheduler requests. Please wait before retrying.',
          code: 'RATE_LIMITED',
        });
        return;
      }

      // Reject any attempt to pass secrets via URL query parameters
      if (hasQueryStringSecretAttempt(req)) {
        res.status(401).json({
          error: 'Cron secret must be sent strictly via the X-Cron-Secret header, never in URL query parameters.',
          code: 'QUERY_SECRET_FORBIDDEN',
        });
        return;
      }

      // Require HTTPS in production (direct TLS or trusted Cloud Run X-Forwarded-Proto: https)
      if (requireHttps && !isHttpsRequest(req)) {
        res.status(403).json({
          error: 'Scheduler endpoint requires HTTPS in production.',
          code: 'HTTPS_REQUIRED',
        });
        return;
      }

      const authMode = resolveSchedulerAuthMode(options.schedulerAuthMode);
      if (authMode !== 'secret') {
        res.status(503).json({
          error: 'Unsupported SCHEDULER_AUTH_MODE configuration. Expected SCHEDULER_AUTH_MODE=secret.',
          code: 'SCHEDULER_AUTH_MISCONFIGURED',
        });
        return;
      }

      const configuredSecret = cleanStr(options.cronSecret ?? process.env.NOTIFICATION_CRON_SECRET);
      if (!isValidConfiguredCronSecret(configuredSecret)) {
        res.status(503).json({
          error: 'Scheduler secret is not configured. Failing closed until NOTIFICATION_CRON_SECRET is set.',
          code: 'SCHEDULER_SECRET_NOT_CONFIGURED',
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
        });
        return;
      }

      if (options.hasAdminDb === false) {
        res.status(503).json({
          error:
            'Firestore Admin SDK access is unavailable for automated cron ticks. Scheduler failed closed instead of returning an empty result.',
          code: 'ADMIN_DB_UNAVAILABLE',
          firestoreMode: 'rest_fallback',
        });
        return;
      }

      const summary = await runSchedulerTick('');
      res.status(200).json(summary);
    } catch (err: any) {
      res.status(503).json({
        error: 'Temporary scheduler database or dispatch error. Retry on next tick.',
        code: 'SCHEDULER_TEMPORARY_UNAVAILABLE',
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
    startBackgroundTicker,
    getHealthSnapshot,
    mirrorSchedule: (schedule: RecurringSchedule) => {
      if (schedule?.classId && schedule.status !== 'draft') {
        mirroredSchedulesByClassKey.set(cleanScheduleClassKey(schedule.classId), schedule);
      }
    },
  };
}
