/**
 * Authoritative Server-Side Teacher Class Cancellation, Controlled Restoration,
 * Outbox-Backed Chunked Student Notification Fan-Out, and Smart Live Attendance
 * Reconciliation Router for AWKUM ClassHub.
 *
 * Mounted at `/api/class-cancellations` in `server.ts`.
 */

import crypto from 'node:crypto';
import express, { Request, Response, Router } from 'express';
import type {
  FirestoreFieldFilter,
  InvitationVerifiedCaller,
  TeacherInvitationDbAdapter,
} from './teacherInvitationHandler';
import {
  AttendanceDependencyState,
  CLASS_CANCELLATION_INSTITUTION_ID,
  ClassScheduleExceptionDoc,
  ClassScheduleExceptionHistoryEntry,
  DEFAULT_NOTIFICATION_CHUNK_SIZE,
  NotificationDeliverySummary,
  NotificationOutboxDoc,
  NotificationOutboxEventType,
  NotificationOutboxStatus,
  NotificationRecipientCandidate,
  TeacherScheduledClassItem,
  buildDeterministicExceptionId,
  buildDeterministicNotificationId,
  buildDeterministicScheduledSessionId,
  chunkArray,
  cleanScheduleClassKey,
  deduplicateNotificationRecipients,
  doClassSectionLabelsMatch,
  doesScheduleEntryBelongToTeacherAssignment,
  evaluateOccurrenceLifecycleStatus,
  formatCancellationNotificationPayload,
  formatHumanDateFromIso,
  formatRestorationNotificationPayload,
  formatTimeRange12Hour,
  getWeekdayDisplayName,
  resolveActiveSectionRecipients,
  sanitizeCancellationInput,
} from '../lib/classCancellationPolicy';
import {
  RecurringSchedule,
  RecurringScheduleEntry,
  ScheduleOverrideItem,
  WEEKDAY_FULL_NAMES,
  calculateLiveScheduleState,
  getKarachiDateTime,
  getWeekdayForDateString,
  normalizeWeekday,
  timeStringToMinutes,
} from '../lib/scheduleEngine';
import {
  ATTENDANCE_INSTITUTION_ID,
  getDeterministicDailyAttendanceId,
} from '../lib/smartAttendancePolicy';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';
import { formatSectionDisplayLabel } from '../lib/academicStructurePolicy';
import {
  fanOutNotificationsAndPush,
  isPushVapidConfigured,
  sendPushToMatchingSubscribers,
} from './pushNotificationHandler';
import { formatManualCancellationAlertPayload } from '../lib/notificationPolicy';

export type ClassCancellationDbAdapter = TeacherInvitationDbAdapter;
export type ClassCancellationVerifiedCaller = InvitationVerifiedCaller;

export interface ClassCancellationHandlerOptions {
  authenticate: (req: Request) => Promise<ClassCancellationVerifiedCaller | null>;
  db: ClassCancellationDbAdapter;
  now?: () => number;
  notificationChunkSize?: number;
  /** Optional test hook invoked before each individual notification write */
  onBeforeNotificationWrite?: (params: {
    outboxId: string;
    recipientUid: string;
    notificationDocId: string;
    attempt: number;
  }) => Promise<void> | void;
  /** Invoked after a class occurrence is cancelled or restored to refresh notificationDailyPlans */
  onScheduleExceptionChanged?: (event: {
    action: 'cancelled' | 'restored';
    classId: string;
    sectionId: string | null;
    occurrenceDate: string;
    teacherUid: string | null;
    idToken: string;
  }) => Promise<void> | void;
}

class ApiError extends Error {
  status: number;
  code: string;
  extra?: Record<string, any>;

  constructor(status: number, code: string, message: string, extra?: Record<string, any>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

function normalizeEmail(val: unknown): string {
  return String(val || '').trim().toLowerCase();
}

function isIsoDate(val: unknown): val is string {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}

async function queryDocsWithFallback(
  db: ClassCancellationDbAdapter,
  collection: string,
  filters: FirestoreFieldFilter[],
  idToken: string,
  maxDocs = 500
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  if (db.queryDocs) {
    try {
      return await db.queryDocs(collection, filters, idToken, maxDocs);
    } catch {
      // Fallback to listDocs + exact in-memory filter
    }
  }
  const all = await db.listDocs(collection, idToken, maxDocs).catch(() => []);
  return all.filter((doc) =>
    filters.every((f) => {
      const actual = doc.data?.[f.field];
      const op = f.op || 'EQUAL';
      if (op === 'EQUAL') return actual === f.value;
      if (op === 'NOT_EQUAL') return actual !== f.value;
      if (op === 'IN' && Array.isArray(f.value)) return f.value.includes(actual);
      return true;
    })
  );
}

interface ResolvedCallerActor {
  uid: string;
  email: string;
  name: string;
  isAdmin: boolean;
  isActiveTeacher: boolean;
  userDoc: Record<string, any> | null;
}

async function resolveCallerActor(
  db: ClassCancellationDbAdapter,
  caller: ClassCancellationVerifiedCaller
): Promise<ResolvedCallerActor> {
  const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
  const status = String(userDoc?.status || 'active').toLowerCase();
  if (userDoc && (status === 'suspended' || status === 'deleted' || status === 'inactive')) {
    throw new ApiError(
      403,
      'ACCOUNT_INACTIVE',
      'Your account is suspended or inactive and cannot perform this action.'
    );
  }

  const email = normalizeEmail(caller.email || userDoc?.email);
  const roles: string[] = Array.isArray(userDoc?.roles)
    ? userDoc.roles.map((r: any) => String(r).toLowerCase())
    : userDoc?.role
      ? [String(userDoc.role).toLowerCase()]
      : [];

  let isAdmin =
    isMasterAdminEmailPolicy(email) ||
    roles.includes('admin') ||
    roles.includes('master_admin');
  if (!isAdmin) {
    const adminDoc = await db
      .getDoc('admins', caller.uid, caller.idToken)
      .catch(() => null);
    if (adminDoc && String(adminDoc.status || 'active').toLowerCase() === 'active') {
      isAdmin = true;
    }
  }

  const teacherStatus = String(userDoc?.teacherStatus || '').trim().toLowerCase();
  const isTeacherRevokedOrPending =
    teacherStatus === 'revoked' ||
    teacherStatus === 'suspended' ||
    teacherStatus === 'registration_pending_verification';

  const name =
    String(userDoc?.name || userDoc?.displayName || '').trim() ||
    email.split('@')[0] ||
    'Instructor';

  return {
    uid: caller.uid,
    email,
    name,
    isAdmin,
    isActiveTeacher: Boolean(userDoc) && !isTeacherRevokedOrPending && roles.includes('teacher'),
    userDoc,
  };
}

interface LoadedAcademicContext {
  activeAssignments: Array<{ id: string; data: Record<string, any> }>;
  publishedSchedules: Array<{ id: string; data: Record<string, any> }>;
  subjectsById: Map<string, Record<string, any>>;
  sectionsById: Map<string, Record<string, any>>;
  classesById: Map<string, Record<string, any>>;
  enrollments: Array<{ id: string; data: Record<string, any> }>;
  usersByUid: Map<string, Record<string, any>>;
  activeCrAssignments: Array<{ id: string; data: Record<string, any> }>;
  activeGrAssignments: Array<{ id: string; data: Record<string, any> }>;
  exceptionsById: Map<string, ClassScheduleExceptionDoc>;
  overridesById: Map<string, ScheduleOverrideItem>;
  attendanceSessionsById: Map<string, Record<string, any>>;
  assistantTasks: Array<{ id: string; data: Record<string, any> }>;
  outboxById: Map<string, NotificationOutboxDoc>;
}

async function loadTeacherWorkspaceContext(params: {
  db: ClassCancellationDbAdapter;
  teacherUid: string;
  occurrenceDate: string;
  idToken: string;
}): Promise<LoadedAcademicContext> {
  const { db, teacherUid, occurrenceDate, idToken } = params;

  const [
    teacherAssignmentsRaw,
    allSchedules,
    allSubjects,
    allSections,
    allClasses,
    allEnrollments,
    allUsers,
    allCrAssignments,
    allGrAssignments,
    dateExceptions,
    dateOverrides,
    dateAttendanceSessions,
    dateAssistantTasks,
    dateOutbox,
  ] = await Promise.all([
    queryDocsWithFallback(
      db,
      'subjectTeacherAssignments',
      [{ field: 'teacherUid', value: teacherUid }],
      idToken,
      200
    ),
    db.listDocs('schedules', idToken, 200).catch(() => []),
    db.listDocs('subjects', idToken, 500).catch(() => []),
    db.listDocs('sections', idToken, 300).catch(() => []),
    db.listDocs('academicClasses', idToken, 200).catch(() => []),
    db.listDocs('studentEnrollments', idToken, 1000).catch(() => []),
    db.listDocs('users', idToken, 1000).catch(() => []),
    db.listDocs('crAssignments', idToken, 300).catch(() => []),
    db.listDocs('grAssignments', idToken, 300).catch(() => []),
    queryDocsWithFallback(
      db,
      'classScheduleExceptions',
      [{ field: 'occurrenceDate', value: occurrenceDate }],
      idToken,
      300
    ),
    queryDocsWithFallback(
      db,
      'scheduleOverrides',
      [{ field: 'date', value: occurrenceDate }],
      idToken,
      300
    ),
    queryDocsWithFallback(
      db,
      'attendanceSessions',
      [{ field: 'date', value: occurrenceDate }],
      idToken,
      200
    ),
    queryDocsWithFallback(
      db,
      'attendanceAssistantTasks',
      [{ field: 'attendanceDate', value: occurrenceDate }],
      idToken,
      200
    ),
    queryDocsWithFallback(
      db,
      'notificationOutbox',
      [{ field: 'occurrenceDate', value: occurrenceDate }],
      idToken,
      300
    ),
  ]);

  const activeAssignments = teacherAssignmentsRaw.filter(
    (a) => String(a.data?.status || '').toLowerCase() === 'active'
  );
  const publishedSchedules = allSchedules.filter(
    (s) => String(s.data?.status || '').toLowerCase() === 'published' && Array.isArray(s.data?.items)
  );

  const subjectsById = new Map<string, Record<string, any>>();
  for (const s of allSubjects) subjectsById.set(s.id, s.data);

  const sectionsById = new Map<string, Record<string, any>>();
  for (const s of allSections) sectionsById.set(s.id, s.data);

  const classesById = new Map<string, Record<string, any>>();
  for (const c of allClasses) classesById.set(c.id, c.data);

  const usersByUid = new Map<string, Record<string, any>>();
  for (const u of allUsers) {
    const uid = String(u.data?.uid || u.id || '').trim();
    if (uid) usersByUid.set(uid, u.data);
  }

  const activeCrAssignments = allCrAssignments.filter(
    (c) => String(c.data?.status || '').toLowerCase() === 'active'
  );
  const activeGrAssignments = allGrAssignments.filter(
    (g) => String(g.data?.status || '').toLowerCase() === 'active'
  );

  const exceptionsById = new Map<string, ClassScheduleExceptionDoc>();
  for (const exc of dateExceptions) {
    exceptionsById.set(exc.id, { ...(exc.data as ClassScheduleExceptionDoc), id: exc.id });
  }

  const overridesById = new Map<string, ScheduleOverrideItem>();
  for (const ov of dateOverrides) {
    overridesById.set(ov.id, { ...(ov.data as ScheduleOverrideItem), id: ov.id });
  }

  const attendanceSessionsById = new Map<string, Record<string, any>>();
  for (const att of dateAttendanceSessions) {
    attendanceSessionsById.set(att.id, { ...att.data, id: att.id });
  }

  const outboxById = new Map<string, NotificationOutboxDoc>();
  for (const ob of dateOutbox) {
    outboxById.set(ob.id, { ...(ob.data as NotificationOutboxDoc), id: ob.id });
  }

  return {
    activeAssignments,
    publishedSchedules,
    subjectsById,
    sectionsById,
    classesById,
    enrollments: allEnrollments,
    usersByUid,
    activeCrAssignments,
    activeGrAssignments,
    exceptionsById,
    overridesById,
    attendanceSessionsById,
    assistantTasks: dateAssistantTasks,
    outboxById,
  };
}

function isAssignmentOfferingActive(
  assignment: Record<string, any>,
  subjectsById: Map<string, Record<string, any>>,
  sectionsById: Map<string, Record<string, any>>,
  classesById: Map<string, Record<string, any>>
): boolean {
  if (String(assignment.status || '').toLowerCase() !== 'active') return false;

  const subjectDoc = subjectsById.get(String(assignment.subjectId || ''));
  if (subjectDoc) {
    const st = String(subjectDoc.status || 'active').toLowerCase();
    if (st === 'archived' || st === 'deleted' || st === 'inactive') return false;
  }

  const sectionId = String(assignment.sectionId || subjectDoc?.sectionId || '').trim();
  if (sectionId) {
    const secDoc = sectionsById.get(sectionId);
    if (secDoc) {
      const st = String(secDoc.status || 'active').toLowerCase();
      if (st === 'archived' || st === 'deleted' || st === 'inactive') return false;
    }
  }

  const classId = String(assignment.academicClassId || assignment.classId || subjectDoc?.classId || '').trim();
  if (classId) {
    const clsDoc = classesById.get(classId);
    if (clsDoc) {
      const st = String(clsDoc.status || 'active').toLowerCase();
      if (st === 'archived' || st === 'deleted' || st === 'inactive') return false;
    }
  }

  return true;
}

function resolveAttendanceDependencyForOccurrence(params: {
  assignedClass: string;
  occurrenceDate: string;
  scheduledSessionId: string;
  attendanceSessionsById: Map<string, Record<string, any>>;
  assistantTasks: Array<{ id: string; data: Record<string, any> }>;
}): {
  attendanceState: AttendanceDependencyState;
  attendanceWarning: string | null;
  activeAssistantTaskId: string | null;
  dailySessionDoc: Record<string, any> | null;
  activeAssistantTaskDoc: { id: string; data: Record<string, any> } | null;
} {
  const dailyId = getDeterministicDailyAttendanceId(params.assignedClass, params.occurrenceDate);
  let dailySessionDoc = params.attendanceSessionsById.get(dailyId) || null;
  if (!dailySessionDoc) {
    for (const doc of params.attendanceSessionsById.values()) {
      const docClass = String(doc.assignedClass || doc.classId || '');
      if (
        cleanScheduleClassKey(docClass) === cleanScheduleClassKey(params.assignedClass) &&
        String(doc.date || doc.attendanceDate || '') === params.occurrenceDate
      ) {
        dailySessionDoc = doc;
        break;
      }
    }
  }

  const activeAssistantTaskDoc =
    params.assistantTasks.find((t) => {
      const d = t.data || {};
      const status = String(d.status || '').toLowerCase();
      return (
        String(d.scheduledSessionId || '') === params.scheduledSessionId &&
        (status === 'active' || status === 'in_progress')
      );
    }) || null;

  const isConfirmed =
    Boolean(dailySessionDoc?.finalized === true) ||
    String(dailySessionDoc?.workflowStatus || '').toLowerCase() === 'confirmed';
  const sameSourceSession =
    Boolean(dailySessionDoc) &&
    String(dailySessionDoc?.sourceScheduledSessionId || '') === params.scheduledSessionId;

  if (dailySessionDoc && isConfirmed && sameSourceSession) {
    return {
      attendanceState: 'finalized_this_session',
      attendanceWarning:
        'Official daily attendance has already been confirmed for this class session.',
      activeAssistantTaskId: activeAssistantTaskDoc?.id || null,
      dailySessionDoc,
      activeAssistantTaskDoc,
    };
  }

  if (activeAssistantTaskDoc || (dailySessionDoc && !isConfirmed && sameSourceSession)) {
    return {
      attendanceState: 'in_progress_this_session',
      attendanceWarning: activeAssistantTaskDoc
        ? `A temporary attendance assistant (${String(activeAssistantTaskDoc.data?.assistantName || 'Student Assistant')}) is currently assigned for this class. Cancelling will safely revoke that session task while preserving any already-recorded entries.`
        : 'In-progress attendance exists for this class session. Cancelling will stop live attendance for this slot while preserving already-recorded entries.',
      activeAssistantTaskId: activeAssistantTaskDoc?.id || null,
      dailySessionDoc,
      activeAssistantTaskDoc,
    };
  }

  if (dailySessionDoc && !sameSourceSession) {
    return {
      attendanceState: 'active_other_session',
      attendanceWarning: null,
      activeAssistantTaskId: null,
      dailySessionDoc,
      activeAssistantTaskDoc: null,
    };
  }

  return {
    attendanceState: 'none',
    attendanceWarning: null,
    activeAssistantTaskId: null,
    dailySessionDoc: null,
    activeAssistantTaskDoc: null,
  };
}

function buildNotificationSummary(
  outbox: NotificationOutboxDoc | null | undefined
): NotificationDeliverySummary | null {
  if (!outbox) return null;
  return {
    outboxId: outbox.id,
    eventType: outbox.eventType,
    status: outbox.status,
    totalRecipients: outbox.totalRecipients,
    deliveredCount: outbox.deliveredCount,
    failedCount: outbox.failedCount,
    pushStatus: outbox.pushStatus || 'not_configured',
    pushSentCount: outbox.pushSentCount ?? 0,
    pushRemovedCount: outbox.pushRemovedCount ?? 0,
    pushConfigured: outbox.pushConfigured ?? false,
    manualAlertCount: outbox.manualAlertCount ?? 0,
    lastError: outbox.lastError || null,
    canRetry:
      outbox.status === 'pending' ||
      outbox.status === 'failed' ||
      outbox.status === 'partial_failure',
  };
}

function aggregateTeacherScheduledClassesForDate(params: {
  ctx: LoadedAcademicContext;
  teacherUid: string;
  teacherName: string;
  teacherEmail: string;
  occurrenceDate: string;
  nowMs: number;
  callerIsAdmin: boolean;
}): TeacherScheduledClassItem[] {
  const { ctx, teacherUid, teacherName, teacherEmail, occurrenceDate, nowMs, callerIsAdmin } =
    params;
  const targetWeekday = getWeekdayForDateString(occurrenceDate);
  const dayOfWeekName = getWeekdayDisplayName(targetWeekday);

  const items: TeacherScheduledClassItem[] = [];
  const seenExceptionIds = new Set<string>();
  const recipientCache = new Map<
    string,
    { recipients: NotificationRecipientCandidate[]; crIncluded: boolean }
  >();

  const getRecipientsForSection = (sectionContext: {
    sectionId: string;
    className: string;
    sectionName: string;
    assignedClass: string;
  }) => {
    const cacheKey =
      sectionContext.sectionId || cleanScheduleClassKey(sectionContext.assignedClass);
    const cached = recipientCache.get(cacheKey);
    if (cached) return cached;
    const resolved = resolveActiveSectionRecipients({
      sectionContext,
      enrollments: ctx.enrollments,
      usersByUid: ctx.usersByUid,
      activeCrAssignments: ctx.activeCrAssignments,
      activeGrAssignments: ctx.activeGrAssignments,
    });
    recipientCache.set(cacheKey, resolved);
    return resolved;
  };

  for (const assignmentRecord of ctx.activeAssignments) {
    const assignment = assignmentRecord.data || {};
    if (
      !isAssignmentOfferingActive(
        assignment,
        ctx.subjectsById,
        ctx.sectionsById,
        ctx.classesById
      )
    ) {
      continue;
    }

    const subjectDoc = ctx.subjectsById.get(String(assignment.subjectId || '')) || {};
    const sectionId = String(assignment.sectionId || subjectDoc.sectionId || '').trim();
    const sectionDoc = sectionId ? ctx.sectionsById.get(sectionId) || {} : {};
    const academicClassId = String(
      assignment.academicClassId ||
        assignment.classId ||
        subjectDoc.classId ||
        sectionDoc.classId ||
        ''
    ).trim();
    const classDoc = academicClassId ? ctx.classesById.get(academicClassId) || {} : {};

    const className = String(
      assignment.className ||
        classDoc.name ||
        subjectDoc.className ||
        sectionDoc.className ||
        ''
    ).trim();
    const sectionName = String(
      assignment.sectionName ||
        sectionDoc.name ||
        subjectDoc.sectionName ||
        ''
    ).trim();
    const assignedClass = String(
      assignment.assignedClass ||
        subjectDoc.assignedClass ||
        (className && sectionName ? formatSectionDisplayLabel(className, sectionName) : className)
    ).trim();

    const subjectId = String(assignment.subjectId || '').trim();
    const subjectName = String(
      assignment.subjectName || subjectDoc.name || subjectDoc.title || 'Assigned Subject'
    ).trim();
    const subjectCode = String(
      assignment.subjectCode || subjectDoc.code || ''
    ).trim();

    for (const scheduleRecord of ctx.publishedSchedules) {
      const scheduleData = scheduleRecord.data || {};
      const scheduleClassId = String(scheduleData.classId || '').trim();
      const scheduleMeta = {
        academicClassId: scheduleData.academicClassId
          ? String(scheduleData.academicClassId)
          : undefined,
        sectionId: scheduleData.sectionId ? String(scheduleData.sectionId) : undefined,
      };

      const scheduleEntries: RecurringScheduleEntry[] = Array.isArray(scheduleData.items)
        ? scheduleData.items
        : [];

      for (const entry of scheduleEntries) {
        if (normalizeWeekday(entry.day) !== targetWeekday) continue;
        const belongs = doesScheduleEntryBelongToTeacherAssignment({
          entry,
          scheduleClassId,
          scheduleMeta,
          assignment: {
            id: assignmentRecord.id,
            teacherUid,
            teacherEmail,
            subjectId,
            subjectCode,
            subjectName,
            assignedClass,
            className,
            sectionName,
            classId: academicClassId,
            sectionId,
          },
        });
        if (!belongs) continue;

        const exceptionId = buildDeterministicExceptionId(
          scheduleClassId,
          occurrenceDate,
          entry.id
        );
        if (seenExceptionIds.has(exceptionId)) continue;
        seenExceptionIds.add(exceptionId);

        const startTime = String(entry.startTime || '09:00');
        const endTime = String(entry.endTime || '10:30');
        const scheduledSessionId = buildDeterministicScheduledSessionId(
          entry.id,
          occurrenceDate,
          startTime
        );

        const exceptionDoc = ctx.exceptionsById.get(exceptionId) || null;
        const overrideDoc = ctx.overridesById.get(exceptionId) || null;

        let effectiveExceptionStatus: 'cancelled' | 'restored' | null =
          exceptionDoc?.status || null;
        if (!effectiveExceptionStatus && overrideDoc) {
          const ovType = String(overrideDoc.type || '').toLowerCase();
          if (ovType === 'cancelled' || ovType === 'cancel') {
            effectiveExceptionStatus = 'cancelled';
          } else if (ovType === 'restored') {
            effectiveExceptionStatus = 'restored';
          }
        }

        const effectiveAssignedClass = scheduleClassId || assignedClass;
        const attendanceDep = resolveAttendanceDependencyForOccurrence({
          assignedClass: effectiveAssignedClass,
          occurrenceDate,
          scheduledSessionId,
          attendanceSessionsById: ctx.attendanceSessionsById,
          assistantTasks: ctx.assistantTasks,
        });

        const lifecycle = evaluateOccurrenceLifecycleStatus({
          occurrenceDate,
          startTime,
          endTime,
          exceptionStatus: effectiveExceptionStatus,
          wasPreviouslyCancelled: Boolean(exceptionDoc),
          attendanceState: attendanceDep.attendanceState,
          callerIsAdmin,
          nowMs,
        });

        const recipientResolution = getRecipientsForSection({
          sectionId,
          className,
          sectionName,
          assignedClass: effectiveAssignedClass,
        });

        const outboxDoc = exceptionDoc?.notificationOutboxId
          ? ctx.outboxById.get(exceptionDoc.notificationOutboxId) || null
          : null;

        items.push({
          exceptionId,
          scheduledSessionId,
          recurringScheduleId: scheduleRecord.id,
          entryId: entry.id,
          teacherUid,
          teacherAssignmentId: assignmentRecord.id,
          teacherName: String(
            assignment.teacherName || entry.teacherName || teacherName
          ).trim(),
          teacherEmail: normalizeEmail(
            assignment.teacherEmail || entry.teacherEmail || teacherEmail
          ),
          classId: scheduleClassId,
          academicClassId,
          className: className || scheduleClassId,
          sectionId,
          sectionName: sectionName || '',
          assignedClass: effectiveAssignedClass,
          subjectId,
          sectionSubjectOfferingId: subjectId,
          subjectName: String(entry.subjectName || subjectName).trim(),
          subjectCode: String(entry.subjectCode || entry.code || subjectCode).trim(),
          occurrenceDate,
          dayOfWeek: dayOfWeekName,
          startTime,
          endTime,
          displayTime: formatTimeRange12Hour(startTime, endTime),
          room: String(entry.room || 'TBA').trim() || 'TBA',
          lifecycleStatus: lifecycle.lifecycleStatus,
          wasPreviouslyCancelled: Boolean(exceptionDoc),
          canCancel: lifecycle.canCancel,
          cancelBlockedReason: lifecycle.cancelBlockedReason,
          canRestore: lifecycle.canRestore,
          restoreBlockedReason: lifecycle.restoreBlockedReason,
          enrolledStudentCount: recipientResolution.recipients.length,
          crIncludedInCount: recipientResolution.crIncluded,
          attendanceState: attendanceDep.attendanceState,
          attendanceWarning: attendanceDep.attendanceWarning,
          activeAssistantTaskId: attendanceDep.activeAssistantTaskId,
          exception: exceptionDoc,
          notificationSummary: buildNotificationSummary(outboxDoc),
        });
      }
    }
  }

  items.sort((a, b) => {
    const diff = timeStringToMinutes(a.startTime) - timeStringToMinutes(b.startTime);
    if (diff !== 0) return diff;
    return a.subjectName.localeCompare(b.subjectName);
  });

  return items;
}

/**
 * Processes an outbox record by fanning out chunked, deterministic, idempotent in-app
 * notifications to each eligible section student and CR.
 *
 * CRITICAL: Never throws to roll back a committed cancellation. Any delivery failures
 * are recorded truthfully on `notificationOutbox` and `classScheduleExceptions` for retry.
 */
async function processOutboxDelivery(params: {
  db: ClassCancellationDbAdapter;
  outboxId: string;
  idToken: string;
  nowMs: number;
  chunkSize: number;
  recipientsMetaByUid?: Map<string, NotificationRecipientCandidate>;
  onBeforeNotificationWrite?: ClassCancellationHandlerOptions['onBeforeNotificationWrite'];
}): Promise<NotificationDeliverySummary> {
  const { db, outboxId, idToken, nowMs, chunkSize, recipientsMetaByUid, onBeforeNotificationWrite } =
    params;

  const outboxRaw = await db.getDoc('notificationOutbox', outboxId, idToken);
  if (!outboxRaw) {
    throw new ApiError(404, 'OUTBOX_NOT_FOUND', 'Notification outbox record not found.');
  }
  const outbox = { ...(outboxRaw as NotificationOutboxDoc), id: outboxId };
  const nowIso = new Date(nowMs).toISOString();
  const nextAttempt = (Number(outbox.attempts) || 0) + 1;

  const alreadyDelivered = new Set<string>(
    Array.isArray(outbox.deliveredUids) ? outbox.deliveredUids.map(String) : []
  );
  const allRecipients = Array.isArray(outbox.recipientUids)
    ? Array.from(new Set(outbox.recipientUids.map(String).filter(Boolean)))
    : [];
  const pendingUids = allRecipients.filter((uid) => !alreadyDelivered.has(uid));

  if (pendingUids.length === 0) {
    const completedOutbox: NotificationOutboxDoc = {
      ...outbox,
      status: 'completed',
      inAppStatus: 'completed',
      deliveredCount: alreadyDelivered.size,
      failedCount: 0,
      failedUids: [],
      processedAt: outbox.processedAt || nowIso,
      updatedAt: nowIso,
    };
    await db.setDoc('notificationOutbox', outboxId, completedOutbox, idToken).catch(() => {});
    return buildNotificationSummary(completedOutbox)!;
  }

  // Mark processing
  await db
    .setDoc(
      'notificationOutbox',
      outboxId,
      {
        ...outbox,
        status: 'processing',
        inAppStatus: 'processing',
        attempts: nextAttempt,
        updatedAt: nowIso,
      },
      idToken
    )
    .catch(() => {});

  const failedUids: string[] = [];
  let lastError: string | null = null;
  const chunks = chunkArray(pendingUids, chunkSize);

  for (const uidChunk of chunks) {
    await Promise.all(
      uidChunk.map(async (recipientUid) => {
        const notifDocId = buildDeterministicNotificationId({
          eventType: outbox.eventType,
          exceptionId: outbox.exceptionId,
          recipientUid,
          cycleNumber: outbox.cycleNumber || 1,
        });

        try {
          if (onBeforeNotificationWrite) {
            await onBeforeNotificationWrite({
              outboxId,
              recipientUid,
              notificationDocId: notifDocId,
              attempt: nextAttempt,
            });
          }

          const recipientMeta = recipientsMetaByUid?.get(recipientUid);
          const notificationPayload = {
            id: notifDocId,
            idempotencyKey: notifDocId,
            recipientUid,
            recipientEmail: recipientMeta?.email || '',
            recipientRole: recipientMeta?.role || 'student',
            category: 'schedule',
            eventType: outbox.eventType,
            sourceType: outbox.eventType,
            sourceId: outbox.exceptionId,
            exceptionId: outbox.exceptionId,
            scheduledSessionId: outbox.scheduledSessionId,
            outboxEventId: outboxId,
            title: outbox.title,
            message: outbox.message,
            subjectId: outbox.subjectId,
            sectionSubjectOfferingId: outbox.sectionSubjectOfferingId,
            subjectName: outbox.subjectName,
            subjectCode: outbox.subjectCode,
            classId: outbox.classId,
            academicClassId: outbox.academicClassId,
            className: outbox.className,
            sectionId: outbox.sectionId,
            sectionName: outbox.sectionName,
            assignedClass: outbox.assignedClass,
            occurrenceDate: outbox.occurrenceDate,
            originalStartTime: outbox.originalStartTime,
            originalEndTime: outbox.originalEndTime,
            displayTime: outbox.displayTime,
            room: outbox.room,
            teacherUid: outbox.teacherUid,
            teacherName: outbox.teacherName,
            cancellationReason: outbox.reason,
            cancellationNote: outbox.note,
            actionTarget: {
              tab: 'schedule',
              occurrenceDate: outbox.occurrenceDate,
              exceptionId: outbox.exceptionId,
              subjectId: outbox.subjectId,
            },
            read: false,
            readAt: null,
            timestamp: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          await db.setDoc('notifications', notifDocId, notificationPayload, idToken);
          alreadyDelivered.add(recipientUid);
        } catch (err: any) {
          failedUids.push(recipientUid);
          lastError = err?.message || 'Failed to deliver notification to recipient.';
        }
      })
    );
  }

  const deliveredUids = Array.from(alreadyDelivered);
  const deliveredCount = deliveredUids.length;
  const failedCount = failedUids.length;

  let finalStatus: NotificationOutboxStatus = 'completed';
  if (failedCount > 0 && deliveredCount > 0) {
    finalStatus = 'partial_failure';
  } else if (failedCount > 0 && deliveredCount === 0) {
    finalStatus = 'failed';
  }

  const updatedOutbox: NotificationOutboxDoc = {
    ...outbox,
    deliveredUids,
    failedUids,
    totalRecipients: allRecipients.length,
    deliveredCount,
    failedCount,
    status: finalStatus,
    inAppStatus: finalStatus,
    pushStatus: 'not_configured',
    attempts: nextAttempt,
    lastError,
    processedAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  };

  await db.setDoc('notificationOutbox', outboxId, updatedOutbox, idToken).catch(() => {});

  // Sync latest notification delivery status back onto the exception document cleanly
  const existingExc = await db
    .getDoc('classScheduleExceptions', outbox.exceptionId, idToken)
    .catch(() => null);
  if (existingExc) {
    await db
      .setDoc(
        'classScheduleExceptions',
        outbox.exceptionId,
        {
          ...existingExc,
          lastNotificationStatus: finalStatus,
          recipientCount: allRecipients.length,
          updatedAt: new Date(nowMs).toISOString(),
        },
        idToken
      )
      .catch(() => {});
  }

  return buildNotificationSummary(updatedOutbox)!;
}

export function createClassCancellationRouter(options: ClassCancellationHandlerOptions): Router {
  const router = express.Router();
  const { authenticate, db } = options;
  const now = options.now || (() => Date.now());
  const chunkSize = Math.max(1, options.notificationChunkSize || DEFAULT_NOTIFICATION_CHUNK_SIZE);

  const handleError = (res: Response, err: unknown) => {
    if (err instanceof ApiError) {
      res.status(err.status).json({
        success: false,
        code: err.code,
        error: err.message,
        ...(err.extra || {}),
      });
      return;
    }
    const message = err instanceof Error ? err.message : 'Unexpected server error.';
    console.error('[ClassCancellationRouter Error]', message);
    res.status(500).json({
      success: false,
      code: 'INTERNAL_ERROR',
      error: 'Unable to complete the class schedule action right now.',
    });
  };

  /**
   * GET /api/class-cancellations/teacher/today
   * Returns all of the authenticated teacher's scheduled classes for today (Asia/Karachi)
   * across ALL active subjectTeacherAssignments, sorted by start time.
   */
  router.get('/teacher/today', async (req: Request, res: Response) => {
    try {
      const caller = await authenticate(req);
      if (!caller) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Authentication is required.');
      }

      const actor = await resolveCallerActor(db, caller);
      const nowMs = now();
      const karachi = getKarachiDateTime(new Date(nowMs));
      const requestedDate = isIsoDate(req.query.date)
        ? String(req.query.date).trim()
        : karachi.dateString;

      const targetTeacherUid =
        actor.isAdmin && typeof req.query.teacherUid === 'string' && req.query.teacherUid.trim()
          ? req.query.teacherUid.trim()
          : actor.uid;

      const ctx = await loadTeacherWorkspaceContext({
        db,
        teacherUid: targetTeacherUid,
        occurrenceDate: requestedDate,
        idToken: caller.idToken,
      });

      if (!actor.isAdmin && !actor.isActiveTeacher && ctx.activeAssignments.length === 0) {
        throw new ApiError(
          403,
          'TEACHER_ACCESS_REQUIRED',
          'Only active teachers can access Today’s Classes.'
        );
      }

      const targetUser = ctx.usersByUid.get(targetTeacherUid);
      const targetTeacherName = String(targetUser?.name || actor.name).trim();
      const targetTeacherEmail = normalizeEmail(targetUser?.email || actor.email);

      const classes = aggregateTeacherScheduledClassesForDate({
        ctx,
        teacherUid: targetTeacherUid,
        teacherName: targetTeacherName,
        teacherEmail: targetTeacherEmail,
        occurrenceDate: requestedDate,
        nowMs,
        callerIsAdmin: actor.isAdmin,
      });

      const historyExceptions = Array.from(ctx.exceptionsById.values())
        .filter((e) => e.teacherUid === targetTeacherUid)
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

      res.json({
        success: true,
        serverDate: karachi.dateString,
        requestedDate,
        dayOfWeek: getWeekdayDisplayName(getWeekdayForDateString(requestedDate)),
        serverTimeKarachi: karachi.time,
        timezone: 'Asia/Karachi',
        activeAssignmentCount: ctx.activeAssignments.length,
        classes,
        summary: {
          total: classes.length,
          upcoming: classes.filter((c) => c.lifecycleStatus === 'upcoming').length,
          live: classes.filter((c) => c.lifecycleStatus === 'live').length,
          completed: classes.filter((c) => c.lifecycleStatus === 'completed').length,
          cancelled: classes.filter((c) => c.lifecycleStatus === 'cancelled').length,
          restored: classes.filter((c) => c.lifecycleStatus === 'restored').length,
        },
        todayHistory: historyExceptions,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  /**
   * GET /api/class-cancellations/occurrence/:exceptionId
   * Fetches fresh single-occurrence details, live enrolled student count, and attendance state
   * for the confirmation dialog.
   */
  router.get('/occurrence/:exceptionId', async (req: Request, res: Response) => {
    try {
      const caller = await authenticate(req);
      if (!caller) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Authentication is required.');
      }

      const actor = await resolveCallerActor(db, caller);
      const exceptionId = String(req.params.exceptionId || '').trim();
      if (!exceptionId) {
        throw new ApiError(400, 'INVALID_EXCEPTION_ID', 'Occurrence ID is required.');
      }

      const nowMs = now();
      const karachi = getKarachiDateTime(new Date(nowMs));
      const requestedDate = isIsoDate(req.query.date)
        ? String(req.query.date).trim()
        : karachi.dateString;

      const ctx = await loadTeacherWorkspaceContext({
        db,
        teacherUid: actor.uid,
        occurrenceDate: requestedDate,
        idToken: caller.idToken,
      });

      const classes = aggregateTeacherScheduledClassesForDate({
        ctx,
        teacherUid: actor.uid,
        teacherName: actor.name,
        teacherEmail: actor.email,
        occurrenceDate: requestedDate,
        nowMs,
        callerIsAdmin: actor.isAdmin,
      });

      const found = classes.find((c) => c.exceptionId === exceptionId);
      if (!found) {
        throw new ApiError(
          404,
          'OCCURRENCE_NOT_FOUND',
          'Scheduled class occurrence not found or not assigned to your account.'
        );
      }

      res.json({
        success: true,
        occurrence: found,
        serverDate: karachi.dateString,
        serverTimeKarachi: karachi.time,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  /**
   * POST /api/class-cancellations/cancel
   * Transactional, idempotent single-occurrence class cancellation with
   * Smart Live Attendance reconciliation and chunked student notification fan-out.
   */
  router.post('/cancel', async (req: Request, res: Response) => {
    try {
      const caller = await authenticate(req);
      if (!caller) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Authentication is required.');
      }

      const actor = await resolveCallerActor(db, caller);
      const body = req.body || {};
      const entryId = String(body.entryId || '').trim();
      const recurringScheduleId = String(body.recurringScheduleId || '').trim();
      const requestedClassId = String(body.classId || body.scheduleClassId || '').trim();
      const requestedSubjectId = String(
        body.subjectId || body.sectionSubjectOfferingId || ''
      ).trim();

      if (!entryId) {
        throw new ApiError(400, 'MISSING_ENTRY_ID', 'Scheduled class entryId is required.');
      }

      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();
      const karachi = getKarachiDateTime(new Date(nowMs));
      const occurrenceDate = isIsoDate(body.occurrenceDate)
        ? String(body.occurrenceDate).trim()
        : karachi.dateString;

      if (occurrenceDate < karachi.dateString && !actor.isAdmin) {
        throw new ApiError(
          409,
          'PAST_DATE_NOT_ALLOWED',
          'Past scheduled classes cannot be cancelled.'
        );
      }

      const sanitized = sanitizeCancellationInput({
        reason: body.reason ?? body.cancellationReason,
        note: body.note ?? body.cancellationNote,
      });

      // Load teacher workspace & verify strict active assignment + published schedule entry
      const ctx = await loadTeacherWorkspaceContext({
        db,
        teacherUid: actor.uid,
        occurrenceDate,
        idToken: caller.idToken,
      });

      if (!actor.isAdmin && ctx.activeAssignments.length === 0) {
        throw new ApiError(
          403,
          'FORBIDDEN_TEACHER_SCOPE',
          'You do not have an active teacher assignment for this class.'
        );
      }

      const teacherClasses = aggregateTeacherScheduledClassesForDate({
        ctx,
        teacherUid: actor.uid,
        teacherName: actor.name,
        teacherEmail: actor.email,
        occurrenceDate,
        nowMs,
        callerIsAdmin: actor.isAdmin,
      });

      let targetItem = teacherClasses.find((item) => {
        if (item.entryId !== entryId) return false;
        if (recurringScheduleId && item.recurringScheduleId !== recurringScheduleId) return false;
        if (
          requestedClassId &&
          cleanScheduleClassKey(item.classId) !== cleanScheduleClassKey(requestedClassId)
        ) {
          return false;
        }
        if (requestedSubjectId && item.subjectId !== requestedSubjectId) return false;
        return true;
      });

      // Allow Master Admin to resolve any teacher's scheduled occurrence if requested
      if (!targetItem && actor.isAdmin && recurringScheduleId) {
        const schedDoc = await db
          .getDoc('schedules', recurringScheduleId, caller.idToken)
          .catch(() => null);
        if (schedDoc && Array.isArray(schedDoc.items)) {
          const entry = schedDoc.items.find(
            (e: any) =>
              e.id === entryId &&
              normalizeWeekday(e.day) === getWeekdayForDateString(occurrenceDate)
          );
          if (entry) {
            const schedClassId = String(schedDoc.classId || requestedClassId);
            const exceptionId = buildDeterministicExceptionId(
              schedClassId,
              occurrenceDate,
              entry.id
            );
            const startTime = String(entry.startTime || '09:00');
            const endTime = String(entry.endTime || '10:30');
            const scheduledSessionId = buildDeterministicScheduledSessionId(
              entry.id,
              occurrenceDate,
              startTime
            );
            const existingExc = ctx.exceptionsById.get(exceptionId) || null;
            const attendanceDep = resolveAttendanceDependencyForOccurrence({
              assignedClass: schedClassId,
              occurrenceDate,
              scheduledSessionId,
              attendanceSessionsById: ctx.attendanceSessionsById,
              assistantTasks: ctx.assistantTasks,
            });
            const lifecycle = evaluateOccurrenceLifecycleStatus({
              occurrenceDate,
              startTime,
              endTime,
              exceptionStatus: existingExc?.status || null,
              attendanceState: attendanceDep.attendanceState,
              callerIsAdmin: true,
              nowMs,
            });
            targetItem = {
              exceptionId,
              scheduledSessionId,
              recurringScheduleId,
              entryId: entry.id,
              teacherUid: String(entry.teacherUid || actor.uid),
              teacherAssignmentId: '',
              teacherName: String(entry.teacherName || actor.name),
              teacherEmail: normalizeEmail(entry.teacherEmail || actor.email),
              classId: schedClassId,
              academicClassId: String(schedDoc.academicClassId || ''),
              className: String(schedDoc.className || schedClassId),
              sectionId: String(schedDoc.sectionId || ''),
              sectionName: String(schedDoc.sectionName || ''),
              assignedClass: schedClassId,
              subjectId: String(entry.subjectId || requestedSubjectId),
              sectionSubjectOfferingId: String(entry.subjectId || requestedSubjectId),
              subjectName: String(entry.subjectName || 'Scheduled Class'),
              subjectCode: String(entry.subjectCode || entry.code || ''),
              occurrenceDate,
              dayOfWeek: getWeekdayDisplayName(getWeekdayForDateString(occurrenceDate)),
              startTime,
              endTime,
              displayTime: formatTimeRange12Hour(startTime, endTime),
              room: String(entry.room || 'TBA'),
              lifecycleStatus: lifecycle.lifecycleStatus,
              wasPreviouslyCancelled: Boolean(existingExc),
              canCancel: lifecycle.canCancel,
              cancelBlockedReason: lifecycle.cancelBlockedReason,
              canRestore: lifecycle.canRestore,
              restoreBlockedReason: lifecycle.restoreBlockedReason,
              enrolledStudentCount: 0,
              crIncludedInCount: false,
              attendanceState: attendanceDep.attendanceState,
              attendanceWarning: attendanceDep.attendanceWarning,
              activeAssistantTaskId: attendanceDep.activeAssistantTaskId,
              exception: existingExc,
              notificationSummary: null,
            };
          }
        }
      }

      if (!targetItem) {
        throw new ApiError(
          403,
          'FORBIDDEN_TEACHER_SCOPE',
          'You are not authorized to cancel this scheduled class occurrence, or it is not scheduled for this date.'
        );
      }

      // Check idempotency BEFORE blocking on already-cancelled state
      const existingExcPreCheck = await db
        .getDoc('classScheduleExceptions', targetItem.exceptionId, caller.idToken)
        .catch(() => null);
      if (existingExcPreCheck && existingExcPreCheck.status === 'cancelled') {
        const existingOutbox = existingExcPreCheck.notificationOutboxId
          ? ((await db
              .getDoc(
                'notificationOutbox',
                String(existingExcPreCheck.notificationOutboxId),
                caller.idToken
              )
              .catch(() => null)) as NotificationOutboxDoc | null)
          : null;

        res.json({
          success: true,
          idempotent: true,
          cancellationCommitted: true,
          message: 'This class occurrence was already cancelled.',
          exception: existingExcPreCheck,
          notificationDelivery: buildNotificationSummary(existingOutbox),
          attendanceActionTaken: existingExcPreCheck.attendanceActionTaken || null,
        });
        return;
      }

      // Enforce completed / past occurrence guard
      const lifecycle = evaluateOccurrenceLifecycleStatus({
        occurrenceDate,
        startTime: targetItem.startTime,
        endTime: targetItem.endTime,
        exceptionStatus: existingExcPreCheck?.status || null,
        attendanceState: targetItem.attendanceState,
        callerIsAdmin: actor.isAdmin,
        nowMs,
      });

      if (lifecycle.isPastEndTime) {
        throw new ApiError(
          409,
          'CLASS_ALREADY_COMPLETED',
          'This scheduled class has already ended and cannot be cancelled.'
        );
      }

      if (targetItem.attendanceState === 'finalized_this_session' && !actor.isAdmin) {
        throw new ApiError(
          409,
          'ATTENDANCE_ALREADY_FINALIZED',
          'Official daily attendance has already been confirmed for this class session. Contact Master Admin if an administrative override is required.'
        );
      }

      // Resolve exact section recipients (enrolled students + active section CR + GR)
      const recipientResolution = resolveActiveSectionRecipients({
        sectionContext: {
          sectionId: targetItem.sectionId,
          className: targetItem.className,
          sectionName: targetItem.sectionName,
          assignedClass: targetItem.assignedClass,
        },
        enrollments: ctx.enrollments,
        usersByUid: ctx.usersByUid,
        activeCrAssignments: ctx.activeCrAssignments,
        activeGrAssignments: ctx.activeGrAssignments,
      });

      const recipientsByUid = new Map<string, NotificationRecipientCandidate>();
      for (const r of recipientResolution.recipients) {
        recipientsByUid.set(r.uid, r);
      }

      const notifContent = formatCancellationNotificationPayload({
        subjectName: targetItem.subjectName,
        subjectCode: targetItem.subjectCode,
        className: targetItem.className,
        sectionName: targetItem.sectionName,
        assignedClass: targetItem.assignedClass,
        occurrenceDate,
        displayTime: targetItem.displayTime,
        room: targetItem.room,
        teacherName: actor.name,
        reason: sanitized.reason,
        note: sanitized.note,
      });

      const matchedAttendanceDep = resolveAttendanceDependencyForOccurrence({
        assignedClass: targetItem.assignedClass,
        occurrenceDate,
        scheduledSessionId: targetItem.scheduledSessionId,
        attendanceSessionsById: ctx.attendanceSessionsById,
        assistantTasks: ctx.assistantTasks,
      });
      const dailyAttendanceId =
        matchedAttendanceDep.dailySessionDoc?.id ||
        getDeterministicDailyAttendanceId(targetItem.assignedClass, occurrenceDate);

      // Atomic server transaction for authoritative cancellation + override + attendance reconciliation + outbox creation
      const txResult = await db.runTransaction(caller.idToken, async (tx) => {
        const currentExc = (await tx.getDoc(
          'classScheduleExceptions',
          targetItem!.exceptionId
        )) as ClassScheduleExceptionDoc | null;

        if (currentExc && currentExc.status === 'cancelled') {
          return {
            alreadyCancelled: true as const,
            exception: currentExc,
            outboxId: currentExc.notificationOutboxId || null,
            attendanceActionTaken: currentExc.attendanceActionTaken || null,
          };
        }

        // Re-check daily attendance record inside transaction
        const dailyAtt = await tx.getDoc('attendanceSessions', dailyAttendanceId);
        const dailyIsConfirmed =
          Boolean(dailyAtt?.finalized === true) ||
          String(dailyAtt?.workflowStatus || '').toLowerCase() === 'confirmed';
        const dailyMatchesThisSession =
          Boolean(dailyAtt) &&
          String(dailyAtt?.sourceScheduledSessionId || '') === targetItem!.scheduledSessionId;

        if (dailyAtt && dailyIsConfirmed && dailyMatchesThisSession && !actor.isAdmin) {
          throw new ApiError(
            409,
            'ATTENDANCE_ALREADY_FINALIZED',
            'Official daily attendance has already been confirmed for this class session.'
          );
        }

        let attendanceActionTaken: string | null = null;
        let revokedAssistantTaskId: string | null = null;

        // Reconcile occurrence-bound active temporary assistant task cleanly (if any)
        if (targetItem!.activeAssistantTaskId) {
          const taskDoc = await tx.getDoc(
            'attendanceAssistantTasks',
            targetItem!.activeAssistantTaskId
          );
          const taskStatus = String(taskDoc?.status || '').toLowerCase();
          if (
            taskDoc &&
            String(taskDoc.scheduledSessionId || '') === targetItem!.scheduledSessionId &&
            (taskStatus === 'active' || taskStatus === 'in_progress')
          ) {
            revokedAssistantTaskId = targetItem!.activeAssistantTaskId;
            await tx.setDoc('attendanceAssistantTasks', revokedAssistantTaskId, {
              ...taskDoc,
              status: 'revoked',
              revokedAt: nowIso,
              revokedByUid: actor.uid,
              revokedByName: actor.name,
              revocationReason: `Scheduled class ${targetItem!.subjectName} cancelled by ${actor.name}`,
              updatedAt: nowIso,
            });

            // Include assistant UID in recipients map if not already included
            const assistantUid = String(taskDoc.assistantUid || '').trim();
            if (assistantUid && !recipientsByUid.has(assistantUid)) {
              recipientsByUid.set(assistantUid, {
                uid: assistantUid,
                email: normalizeEmail(taskDoc.assistantEmail),
                name: String(taskDoc.assistantName || 'Student Assistant'),
                role: 'student',
              });
            }

            // Clear active assistant pointer on unconfirmed daily attendance session WITHOUT deleting any saved entries
            if (
              dailyAtt &&
              !dailyIsConfirmed &&
              String(dailyAtt.currentAssistantTaskId || '') === revokedAssistantTaskId
            ) {
              await tx.setDoc('attendanceSessions', dailyAttendanceId, {
                ...dailyAtt,
                currentAssistantTaskId: null,
                currentAssistantStatus: 'revoked',
                updatedAt: nowIso,
              });
            }

            const auditEventId = generateId('att_audit');
            await tx.setDoc('attendanceAudit', auditEventId, {
              id: auditEventId,
              institutionId: ATTENDANCE_INSTITUTION_ID,
              dailyAttendanceId,
              classId: targetItem!.classId,
              sectionId: targetItem!.sectionId,
              assignedClass: targetItem!.assignedClass,
              attendanceDate: occurrenceDate,
              eventType: 'assistant_revoked_due_to_class_cancellation',
              actorUid: actor.uid,
              actorName: actor.name,
              actorRole: actor.isAdmin ? 'master_admin' : 'teacher',
              summary: `Revoked temporary attendance assistant task (${revokedAssistantTaskId}) because scheduled class ${targetItem!.subjectName} (${targetItem!.displayTime}) was cancelled. Existing saved entries preserved.`,
              metadata: {
                exceptionId: targetItem!.exceptionId,
                scheduledSessionId: targetItem!.scheduledSessionId,
                revokedAssistantTaskId,
              },
              createdAt: nowIso,
            });

            attendanceActionTaken =
              'Revoked active occurrence-bound temporary attendance assistant task while preserving recorded entries.';
          }
        } else if (dailyAtt && !dailyIsConfirmed && dailyMatchesThisSession) {
          attendanceActionTaken =
            'Preserved existing unconfirmed attendance entries; live attendance disabled for cancelled slot.';
        } else if (dailyAtt && !dailyMatchesThisSession) {
          attendanceActionTaken =
            'Preserved unrelated daily attendance record from another valid class in this section.';
        }

        const nextCycle = (Number(currentExc?.cycleCount) || 0) + 1;
        const outboxId = `outbox_cancel_c${nextCycle}_${targetItem!.exceptionId}`;
        const recipientUids = Array.from(recipientsByUid.keys());

        const historyEntry: ClassScheduleExceptionHistoryEntry = {
          action: 'cancelled',
          actorUid: actor.uid,
          actorName: actor.name,
          actorEmail: actor.email,
          actorRole: actor.isAdmin ? 'master_admin' : 'teacher',
          reason: sanitized.reason,
          note: sanitized.note,
          at: nowIso,
          outboxEventId: outboxId,
          recipientCount: recipientUids.length,
          attendanceActionTaken,
        };

        const exceptionDoc: ClassScheduleExceptionDoc = {
          id: targetItem!.exceptionId,
          institutionId: CLASS_CANCELLATION_INSTITUTION_ID,
          scheduledSessionId: targetItem!.scheduledSessionId,
          recurringScheduleId: targetItem!.recurringScheduleId,
          entryId: targetItem!.entryId,
          teacherUid: targetItem!.teacherUid,
          teacherAssignmentId: targetItem!.teacherAssignmentId,
          teacherName: targetItem!.teacherName,
          teacherEmail: targetItem!.teacherEmail,
          classId: targetItem!.classId,
          academicClassId: targetItem!.academicClassId,
          className: targetItem!.className,
          sectionId: targetItem!.sectionId,
          sectionName: targetItem!.sectionName,
          assignedClass: targetItem!.assignedClass,
          subjectId: targetItem!.subjectId,
          sectionSubjectOfferingId: targetItem!.sectionSubjectOfferingId,
          subjectName: targetItem!.subjectName,
          subjectCode: targetItem!.subjectCode,
          occurrenceDate,
          dayOfWeek: targetItem!.dayOfWeek,
          originalStartTime: targetItem!.startTime,
          originalEndTime: targetItem!.endTime,
          displayTime: targetItem!.displayTime,
          room: targetItem!.room,
          status: 'cancelled',
          previousStatus: lifecycle.isLiveWindow ? 'live' : 'upcoming',
          cancellationReason: sanitized.reason,
          cancellationNote: sanitized.note,
          cancelledBy: actor.uid,
          cancelledByName: actor.name,
          cancelledByEmail: actor.email,
          cancelledByRole: actor.isAdmin ? 'master_admin' : 'teacher',
          cancelledAt: nowIso,
          restoredBy: currentExc?.restoredBy || null,
          restoredByName: currentExc?.restoredByName || null,
          restoredByEmail: currentExc?.restoredByEmail || null,
          restoredByRole: currentExc?.restoredByRole || null,
          restoredAt: currentExc?.restoredAt || null,
          restoreReason: currentExc?.restoreReason || null,
          notificationOutboxId: outboxId,
          lastNotificationStatus: recipientUids.length > 0 ? 'pending' : 'completed',
          recipientCount: recipientUids.length,
          attendanceActionTaken,
          revokedAssistantTaskId,
          cycleCount: nextCycle,
          history: [...(currentExc?.history || []), historyEntry],
          createdAt: currentExc?.createdAt || nowIso,
          updatedAt: nowIso,
        };

        await tx.setDoc('classScheduleExceptions', targetItem!.exceptionId, exceptionDoc);

        // Mirror active cancellation into `scheduleOverrides` for real-time Student Portal,
        // Weekly Timetable, Offline SW Cache, and Smart Live Attendance compatibility.
        const combinedReason =
          sanitized.reason && sanitized.note
            ? `${sanitized.reason} — ${sanitized.note}`
            : sanitized.reason || sanitized.note || 'Cancelled by instructor';

        await tx.setDoc('scheduleOverrides', targetItem!.exceptionId, {
          id: targetItem!.exceptionId,
          exceptionId: targetItem!.exceptionId,
          scheduledSessionId: targetItem!.scheduledSessionId,
          classId: targetItem!.classId,
          academicClassId: targetItem!.academicClassId,
          sectionId: targetItem!.sectionId,
          subjectId: targetItem!.subjectId,
          date: occurrenceDate,
          entryId: targetItem!.entryId,
          type: 'cancelled',
          reason: combinedReason,
          cancellationReason: sanitized.reason,
          cancellationNote: sanitized.note,
          cancelledByUid: actor.uid,
          cancelledByName: actor.name,
          cancelledAt: nowIso,
          restoredAt: null,
          restoredByName: null,
          createdAt: currentExc?.createdAt || nowIso,
          updatedAt: nowIso,
          createdBy: {
            uid: actor.uid,
            email: actor.email,
            name: actor.name,
            role: actor.isAdmin ? 'master_admin' : 'teacher',
          },
        });

        const outboxDoc: NotificationOutboxDoc = {
          id: outboxId,
          eventId: outboxId,
          exceptionId: targetItem!.exceptionId,
          scheduledSessionId: targetItem!.scheduledSessionId,
          eventType: 'class_cancelled',
          cycleNumber: nextCycle,
          institutionId: CLASS_CANCELLATION_INSTITUTION_ID,
          classId: targetItem!.classId,
          academicClassId: targetItem!.academicClassId,
          className: targetItem!.className,
          sectionId: targetItem!.sectionId,
          sectionName: targetItem!.sectionName,
          assignedClass: targetItem!.assignedClass,
          subjectId: targetItem!.subjectId,
          sectionSubjectOfferingId: targetItem!.sectionSubjectOfferingId,
          subjectName: targetItem!.subjectName,
          subjectCode: targetItem!.subjectCode,
          teacherUid: targetItem!.teacherUid,
          teacherName: actor.name,
          occurrenceDate,
          originalStartTime: targetItem!.startTime,
          originalEndTime: targetItem!.endTime,
          displayTime: targetItem!.displayTime,
          room: targetItem!.room,
          reason: sanitized.reason,
          note: sanitized.note,
          title: notifContent.title,
          message: notifContent.message,
          recipientUids,
          deliveredUids: [],
          failedUids: [],
          totalRecipients: recipientUids.length,
          deliveredCount: 0,
          failedCount: 0,
          chunkSize,
          status: recipientUids.length > 0 ? 'pending' : 'completed',
          inAppStatus: recipientUids.length > 0 ? 'pending' : 'completed',
          pushStatus: 'not_configured',
          attempts: 0,
          lastError: null,
          createdByUid: actor.uid,
          createdAt: nowIso,
          processedAt: recipientUids.length === 0 ? nowIso : null,
          updatedAt: nowIso,
        };

        await tx.setDoc('notificationOutbox', outboxId, outboxDoc);

        await tx.addDoc('auditLogs', {
          action: 'Scheduled Class Cancelled',
          performedBy: actor.email,
          actorUid: actor.uid,
          category: 'academic',
          status: 'success',
          details: `${actor.name} cancelled ${targetItem!.subjectName}${targetItem!.subjectCode ? ` (${targetItem!.subjectCode})` : ''} for ${targetItem!.assignedClass} on ${formatHumanDateFromIso(occurrenceDate)} (${targetItem!.displayTime}). Recipients queued: ${recipientUids.length}.${sanitized.reason ? ` Reason: ${sanitized.reason}.` : ''}`,
          timestamp: nowIso,
        });

        return {
          alreadyCancelled: false as const,
          exception: exceptionDoc,
          outboxId,
          attendanceActionTaken,
        };
      });

      if (txResult.alreadyCancelled) {
        const existingOutbox = txResult.outboxId
          ? ((await db
              .getDoc('notificationOutbox', txResult.outboxId, caller.idToken)
              .catch(() => null)) as NotificationOutboxDoc | null)
          : null;
        res.json({
          success: true,
          idempotent: true,
          cancellationCommitted: true,
          message: 'This class occurrence was already cancelled.',
          exception: txResult.exception,
          notificationDelivery: buildNotificationSummary(existingOutbox),
          attendanceActionTaken: txResult.attendanceActionTaken,
        });
        return;
      }

      // Execute chunked, idempotent student notification fan-out outside the transaction
      // so notification delivery failures NEVER roll back the committed cancellation.
      const notificationDelivery = await processOutboxDelivery({
        db,
        outboxId: txResult.outboxId!,
        idToken: caller.idToken,
        nowMs: now(),
        chunkSize,
        recipientsMetaByUid: recipientsByUid,
        onBeforeNotificationWrite: options.onBeforeNotificationWrite,
      });

      const pushConfigured = isPushVapidConfigured();
      const pushRes = await sendPushToMatchingSubscribers({
        db,
        idToken: caller.idToken,
        category: 'cancellations',
        title: notifContent.title,
        body: notifContent.message.slice(0, 180),
        url: '/schedule',
        eventId: txResult.outboxId!,
        recipientUids: Array.from(recipientsByUid.keys()),
        classId: targetItem.academicClassId || targetItem.classId,
        sectionId: targetItem.sectionId,
        targetClass: targetItem.assignedClass,
        excludeUid: actor.uid,
      }).catch(() => ({ sent: 0, removed: 0, failed: 0 }));

      const resolvedPushStatus: NotificationOutboxDoc['pushStatus'] = pushConfigured
        ? pushRes.sent > 0
          ? 'sent'
          : 'no_subscribers'
        : 'not_configured';

      const currentOutbox = await db
        .getDoc('notificationOutbox', txResult.outboxId!, caller.idToken)
        .catch(() => null);
      if (currentOutbox) {
        await db
          .setDoc(
            'notificationOutbox',
            txResult.outboxId!,
            {
              ...currentOutbox,
              pushStatus: resolvedPushStatus,
              pushSentCount: pushRes.sent,
              pushRemovedCount: pushRes.removed,
              pushConfigured,
              updatedAt: new Date(now()).toISOString(),
            },
            caller.idToken
          )
          .catch(() => {});
      }

      const finalDelivery: NotificationDeliverySummary = {
        ...notificationDelivery,
        pushStatus: resolvedPushStatus,
        pushSentCount: pushRes.sent,
        pushRemovedCount: pushRes.removed,
        pushConfigured,
      };

      const refreshedException =
        ((await db
          .getDoc('classScheduleExceptions', targetItem.exceptionId, caller.idToken)
          .catch(() => null)) as ClassScheduleExceptionDoc | null) || txResult.exception;

      if (options.onScheduleExceptionChanged) {
        await Promise.resolve(
          options.onScheduleExceptionChanged({
            action: 'cancelled',
            classId: targetItem.assignedClass,
            sectionId: targetItem.sectionId || null,
            occurrenceDate,
            teacherUid: targetItem.teacherUid || null,
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.json({
        success: true,
        idempotent: false,
        cancellationCommitted: true,
        message:
          finalDelivery.failedCount > 0
            ? `Class cancelled. ${finalDelivery.deliveredCount} of ${finalDelivery.totalRecipients} student notifications delivered; retry is available.`
            : finalDelivery.totalRecipients > 0
              ? `Class cancelled and ${finalDelivery.deliveredCount} student${finalDelivery.deliveredCount === 1 ? '' : 's'} notified.`
              : 'Class cancelled. No active enrolled students were found in this section to notify.',
        exception: refreshedException,
        notificationDelivery: finalDelivery,
        attendanceActionTaken: txResult.attendanceActionTaken,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  /**
   * POST /api/class-cancellations/restore
   * Controlled restoration of a cancelled occurrence before scheduled end time
   * (or by Master Admin after end time). Preserves full cancellation audit history
   * and notifies the exact same section students.
   */
  router.post('/restore', async (req: Request, res: Response) => {
    try {
      const caller = await authenticate(req);
      if (!caller) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Authentication is required.');
      }

      const actor = await resolveCallerActor(db, caller);
      const body = req.body || {};
      const exceptionId = String(body.exceptionId || '').trim();
      const restoreReason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim().slice(0, 200)
          : null;

      if (!exceptionId) {
        throw new ApiError(400, 'MISSING_EXCEPTION_ID', 'exceptionId is required.');
      }

      const existingExc = (await db
        .getDoc('classScheduleExceptions', exceptionId, caller.idToken)
        .catch(() => null)) as ClassScheduleExceptionDoc | null;

      if (!existingExc) {
        throw new ApiError(404, 'EXCEPTION_NOT_FOUND', 'Cancelled class exception record not found.');
      }

      // Enforce strict teacher ownership or Master Admin authority
      if (!actor.isAdmin) {
        if (existingExc.teacherUid !== actor.uid) {
          throw new ApiError(
            403,
            'FORBIDDEN_TEACHER_SCOPE',
            'Only the assigned teacher or Master Admin can restore this cancelled class.'
          );
        }
        // Verify teacher's assignment is still active
        const assignments = await queryDocsWithFallback(
          db,
          'subjectTeacherAssignments',
          [
            { field: 'teacherUid', value: actor.uid },
            { field: 'subjectId', value: existingExc.subjectId },
          ],
          caller.idToken,
          50
        );
        const hasActive = assignments.some(
          (a) => String(a.data?.status || '').toLowerCase() === 'active'
        );
        if (!hasActive) {
          throw new ApiError(
            403,
            'ASSIGNMENT_REVOKED',
            'Your active teacher assignment for this subject is no longer active.'
          );
        }
      }

      // Idempotency check if already restored
      if (existingExc.status === 'restored') {
        const existingOutbox = existingExc.notificationOutboxId
          ? ((await db
              .getDoc('notificationOutbox', existingExc.notificationOutboxId, caller.idToken)
              .catch(() => null)) as NotificationOutboxDoc | null)
          : null;
        res.json({
          success: true,
          idempotent: true,
          restorationCommitted: true,
          message: 'This class occurrence was already restored.',
          exception: existingExc,
          notificationDelivery: buildNotificationSummary(existingOutbox),
        });
        return;
      }

      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();

      const lifecycle = evaluateOccurrenceLifecycleStatus({
        occurrenceDate: existingExc.occurrenceDate,
        startTime: existingExc.originalStartTime,
        endTime: existingExc.originalEndTime,
        exceptionStatus: 'cancelled',
        callerIsAdmin: actor.isAdmin,
        nowMs,
      });

      if (!lifecycle.canRestore) {
        throw new ApiError(
          409,
          'CLASS_ALREADY_COMPLETED',
          lifecycle.restoreBlockedReason ||
            'Scheduled class time has already ended and cannot be restored by a teacher.'
        );
      }

      // Resolve exact active section students + CR + GR for restoration notification
      const [allEnrollments, allUsers, allCrAssignments, allGrAssignments] = await Promise.all([
        db.listDocs('studentEnrollments', caller.idToken, 1000).catch(() => []),
        db.listDocs('users', caller.idToken, 1000).catch(() => []),
        db.listDocs('crAssignments', caller.idToken, 300).catch(() => []),
        db.listDocs('grAssignments', caller.idToken, 300).catch(() => []),
      ]);

      const usersByUid = new Map<string, Record<string, any>>();
      for (const u of allUsers) {
        const uid = String(u.data?.uid || u.id || '').trim();
        if (uid) usersByUid.set(uid, u.data);
      }

      const recipientResolution = resolveActiveSectionRecipients({
        sectionContext: {
          sectionId: existingExc.sectionId,
          className: existingExc.className,
          sectionName: existingExc.sectionName,
          assignedClass: existingExc.assignedClass,
        },
        enrollments: allEnrollments,
        usersByUid,
        activeCrAssignments: allCrAssignments.filter(
          (c) => String(c.data?.status || '').toLowerCase() === 'active'
        ),
        activeGrAssignments: allGrAssignments.filter(
          (g) => String(g.data?.status || '').toLowerCase() === 'active'
        ),
      });

      const recipientsByUid = new Map<string, NotificationRecipientCandidate>();
      for (const r of recipientResolution.recipients) {
        recipientsByUid.set(r.uid, r);
      }

      const notifContent = formatRestorationNotificationPayload({
        subjectName: existingExc.subjectName,
        subjectCode: existingExc.subjectCode,
        className: existingExc.className,
        sectionName: existingExc.sectionName,
        assignedClass: existingExc.assignedClass,
        occurrenceDate: existingExc.occurrenceDate,
        displayTime: existingExc.displayTime,
        room: existingExc.room,
        actorName: actor.name,
        reason: restoreReason,
      });

      const txResult = await db.runTransaction(caller.idToken, async (tx) => {
        const current = (await tx.getDoc(
          'classScheduleExceptions',
          exceptionId
        )) as ClassScheduleExceptionDoc | null;
        if (!current) {
          throw new ApiError(404, 'EXCEPTION_NOT_FOUND', 'Class exception record not found.');
        }
        if (current.status === 'restored') {
          return {
            alreadyRestored: true as const,
            exception: current,
            outboxId: current.notificationOutboxId || null,
          };
        }

        const cycleNumber = Math.max(1, Number(current.cycleCount) || 1);
        const outboxId = `outbox_restore_c${cycleNumber}_${exceptionId}`;
        const recipientUids = Array.from(recipientsByUid.keys());

        const restoreHistoryEntry: ClassScheduleExceptionHistoryEntry = {
          action: 'restored',
          actorUid: actor.uid,
          actorName: actor.name,
          actorEmail: actor.email,
          actorRole: actor.isAdmin ? 'master_admin' : 'teacher',
          reason: restoreReason,
          note: null,
          at: nowIso,
          outboxEventId: outboxId,
          recipientCount: recipientUids.length,
        };

        const updatedException: ClassScheduleExceptionDoc = {
          ...current,
          status: 'restored',
          restoredBy: actor.uid,
          restoredByName: actor.name,
          restoredByEmail: actor.email,
          restoredByRole: actor.isAdmin ? 'master_admin' : 'teacher',
          restoredAt: nowIso,
          restoreReason,
          notificationOutboxId: outboxId,
          lastNotificationStatus: recipientUids.length > 0 ? 'pending' : 'completed',
          recipientCount: recipientUids.length,
          history: [...(current.history || []), restoreHistoryEntry],
          updatedAt: nowIso,
        };

        await tx.setDoc('classScheduleExceptions', exceptionId, updatedException);

        // Update scheduleOverrides to 'restored' so scheduleEngine, Student Portal,
        // Weekly Timetable, and Smart Live Attendance immediately treat the slot as active again
        // without creating duplicate recurring timetable entries.
        const currentOverride = await tx.getDoc('scheduleOverrides', exceptionId);
        await tx.setDoc('scheduleOverrides', exceptionId, {
          ...(currentOverride || {}),
          id: exceptionId,
          exceptionId,
          scheduledSessionId: current.scheduledSessionId,
          classId: current.classId,
          academicClassId: current.academicClassId,
          sectionId: current.sectionId,
          subjectId: current.subjectId,
          date: current.occurrenceDate,
          entryId: current.entryId,
          type: 'restored',
          reason: restoreReason || 'Class restored',
          restoredByUid: actor.uid,
          restoredByName: actor.name,
          restoredAt: nowIso,
          updatedAt: nowIso,
        });

        const outboxDoc: NotificationOutboxDoc = {
          id: outboxId,
          eventId: outboxId,
          exceptionId,
          scheduledSessionId: current.scheduledSessionId,
          eventType: 'class_restored',
          cycleNumber,
          institutionId: CLASS_CANCELLATION_INSTITUTION_ID,
          classId: current.classId,
          academicClassId: current.academicClassId,
          className: current.className,
          sectionId: current.sectionId,
          sectionName: current.sectionName,
          assignedClass: current.assignedClass,
          subjectId: current.subjectId,
          sectionSubjectOfferingId: current.sectionSubjectOfferingId,
          subjectName: current.subjectName,
          subjectCode: current.subjectCode,
          teacherUid: current.teacherUid,
          teacherName: current.teacherName,
          occurrenceDate: current.occurrenceDate,
          originalStartTime: current.originalStartTime,
          originalEndTime: current.originalEndTime,
          displayTime: current.displayTime,
          room: current.room,
          reason: restoreReason,
          note: null,
          title: notifContent.title,
          message: notifContent.message,
          recipientUids,
          deliveredUids: [],
          failedUids: [],
          totalRecipients: recipientUids.length,
          deliveredCount: 0,
          failedCount: 0,
          chunkSize,
          status: recipientUids.length > 0 ? 'pending' : 'completed',
          inAppStatus: recipientUids.length > 0 ? 'pending' : 'completed',
          pushStatus: 'not_configured',
          attempts: 0,
          lastError: null,
          createdByUid: actor.uid,
          createdAt: nowIso,
          processedAt: recipientUids.length === 0 ? nowIso : null,
          updatedAt: nowIso,
        };

        await tx.setDoc('notificationOutbox', outboxId, outboxDoc);

        await tx.addDoc('auditLogs', {
          action: 'Cancelled Class Restored',
          performedBy: actor.email,
          actorUid: actor.uid,
          category: 'academic',
          status: 'success',
          details: `${actor.name} restored ${current.subjectName}${current.subjectCode ? ` (${current.subjectCode})` : ''} for ${current.assignedClass} on ${formatHumanDateFromIso(current.occurrenceDate)} (${current.displayTime}). Recipients queued: ${recipientUids.length}.`,
          timestamp: nowIso,
        });

        return {
          alreadyRestored: false as const,
          exception: updatedException,
          outboxId,
        };
      });

      if (txResult.alreadyRestored) {
        const existingOutbox = txResult.outboxId
          ? ((await db
              .getDoc('notificationOutbox', txResult.outboxId, caller.idToken)
              .catch(() => null)) as NotificationOutboxDoc | null)
          : null;
        res.json({
          success: true,
          idempotent: true,
          restorationCommitted: true,
          message: 'This class occurrence was already restored.',
          exception: txResult.exception,
          notificationDelivery: buildNotificationSummary(existingOutbox),
        });
        return;
      }

      const notificationDelivery = await processOutboxDelivery({
        db,
        outboxId: txResult.outboxId!,
        idToken: caller.idToken,
        nowMs: now(),
        chunkSize,
        recipientsMetaByUid: recipientsByUid,
        onBeforeNotificationWrite: options.onBeforeNotificationWrite,
      });

      const pushConfigured = isPushVapidConfigured();
      const pushRes = await sendPushToMatchingSubscribers({
        db,
        idToken: caller.idToken,
        category: 'cancellations',
        title: notifContent.title,
        body: notifContent.message.slice(0, 180),
        url: '/schedule',
        eventId: txResult.outboxId!,
        recipientUids: Array.from(recipientsByUid.keys()),
        classId: existingExc.academicClassId || existingExc.classId,
        sectionId: existingExc.sectionId,
        targetClass: existingExc.assignedClass,
        excludeUid: actor.uid,
      }).catch(() => ({ sent: 0, removed: 0, failed: 0 }));

      const resolvedPushStatus: NotificationOutboxDoc['pushStatus'] = pushConfigured
        ? pushRes.sent > 0
          ? 'sent'
          : 'no_subscribers'
        : 'not_configured';

      const currentOutbox = await db
        .getDoc('notificationOutbox', txResult.outboxId!, caller.idToken)
        .catch(() => null);
      if (currentOutbox) {
        await db
          .setDoc(
            'notificationOutbox',
            txResult.outboxId!,
            {
              ...currentOutbox,
              pushStatus: resolvedPushStatus,
              pushSentCount: pushRes.sent,
              pushRemovedCount: pushRes.removed,
              pushConfigured,
              updatedAt: new Date(now()).toISOString(),
            },
            caller.idToken
          )
          .catch(() => {});
      }

      const finalDelivery: NotificationDeliverySummary = {
        ...notificationDelivery,
        pushStatus: resolvedPushStatus,
        pushSentCount: pushRes.sent,
        pushRemovedCount: pushRes.removed,
        pushConfigured,
      };

      const refreshedException =
        ((await db
          .getDoc('classScheduleExceptions', exceptionId, caller.idToken)
          .catch(() => null)) as ClassScheduleExceptionDoc | null) || txResult.exception;

      if (options.onScheduleExceptionChanged) {
        await Promise.resolve(
          options.onScheduleExceptionChanged({
            action: 'restored',
            classId: refreshedException?.assignedClass || existingExc.assignedClass || '',
            sectionId: refreshedException?.sectionId || existingExc.sectionId || null,
            occurrenceDate: refreshedException?.occurrenceDate || existingExc.occurrenceDate || '',
            teacherUid: refreshedException?.teacherUid || existingExc.teacherUid || null,
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.json({
        success: true,
        idempotent: false,
        restorationCommitted: true,
        message:
          finalDelivery.failedCount > 0
            ? `Class restored. ${finalDelivery.deliveredCount} of ${finalDelivery.totalRecipients} student notifications delivered; retry is available.`
            : finalDelivery.totalRecipients > 0
              ? `Class restored and ${finalDelivery.deliveredCount} student${finalDelivery.deliveredCount === 1 ? '' : 's'} notified.`
              : 'Class restored as scheduled.',
        exception: refreshedException,
        notificationDelivery: finalDelivery,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  /**
   * POST /api/class-cancellations/notify-manual
   * Allows the owning teacher or Master Admin to manually push/resend a minimal cancellation
   * alert (with an optional custom note, e.g. makeup class info) to all active section
   * students, CR, and GR.
   */
  router.post('/notify-manual', async (req: Request, res: Response) => {
    try {
      const caller = await authenticate(req);
      if (!caller) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Authentication is required.');
      }

      const actor = await resolveCallerActor(db, caller);
      const body = req.body || {};
      const exceptionId = String(body.exceptionId || '').trim();
      const customNoteRaw = typeof body.customNote === 'string' ? body.customNote : body.note;
      const customNote =
        typeof customNoteRaw === 'string' && customNoteRaw.trim()
          ? customNoteRaw.trim().slice(0, 280)
          : null;

      if (!exceptionId) {
        throw new ApiError(400, 'MISSING_EXCEPTION_ID', 'exceptionId is required.');
      }

      const existingExc = (await db
        .getDoc('classScheduleExceptions', exceptionId, caller.idToken)
        .catch(() => null)) as ClassScheduleExceptionDoc | null;

      if (!existingExc) {
        throw new ApiError(404, 'EXCEPTION_NOT_FOUND', 'Cancelled class exception record not found.');
      }

      if (existingExc.status !== 'cancelled') {
        throw new ApiError(
          409,
          'CLASS_NOT_CANCELLED',
          'Manual cancellation alerts can only be pushed while this class occurrence is cancelled.'
        );
      }

      if (!actor.isAdmin) {
        if (existingExc.teacherUid !== actor.uid) {
          throw new ApiError(
            403,
            'FORBIDDEN_TEACHER_SCOPE',
            'Only the assigned teacher or Master Admin can push alerts for this cancelled class.'
          );
        }
        const assignments = await queryDocsWithFallback(
          db,
          'subjectTeacherAssignments',
          [
            { field: 'teacherUid', value: actor.uid },
            { field: 'subjectId', value: existingExc.subjectId },
          ],
          caller.idToken,
          50
        );
        const hasActive = assignments.some(
          (a) => String(a.data?.status || '').toLowerCase() === 'active'
        );
        if (!hasActive) {
          throw new ApiError(
            403,
            'ASSIGNMENT_REVOKED',
            'Your active teacher assignment for this subject is no longer active.'
          );
        }
      }

      const [allEnrollments, allUsers, allCrAssignments, allGrAssignments] = await Promise.all([
        db.listDocs('studentEnrollments', caller.idToken, 1000).catch(() => []),
        db.listDocs('users', caller.idToken, 1000).catch(() => []),
        db.listDocs('crAssignments', caller.idToken, 300).catch(() => []),
        db.listDocs('grAssignments', caller.idToken, 300).catch(() => []),
      ]);

      const usersByUid = new Map<string, Record<string, any>>();
      for (const u of allUsers) {
        const uid = String(u.data?.uid || u.id || '').trim();
        if (uid) usersByUid.set(uid, u.data);
      }

      const recipientResolution = resolveActiveSectionRecipients({
        sectionContext: {
          sectionId: existingExc.sectionId,
          className: existingExc.className,
          sectionName: existingExc.sectionName,
          assignedClass: existingExc.assignedClass,
        },
        enrollments: allEnrollments,
        usersByUid,
        activeCrAssignments: allCrAssignments.filter(
          (c) => String(c.data?.status || '').toLowerCase() === 'active'
        ),
        activeGrAssignments: allGrAssignments.filter(
          (g) => String(g.data?.status || '').toLowerCase() === 'active'
        ),
      });

      const nextManualCount = (Number(existingExc.manualAlertCount) || 0) + 1;
      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();
      const manualPayload = formatManualCancellationAlertPayload({
        subjectName: existingExc.subjectName,
        subjectCode: existingExc.subjectCode,
        assignedClass: existingExc.assignedClass,
        displayTime: existingExc.displayTime,
        teacherName: actor.name,
        reason: existingExc.cancellationReason,
        customNote: customNote || existingExc.cancellationNote,
      });

      const recipients = recipientResolution.recipients.map((r) => ({
        uid: r.uid,
        email: r.email,
        role: r.role,
      }));

      const fanOutRes = await fanOutNotificationsAndPush({
        db,
        idToken: caller.idToken,
        docIdPrefix: `manual_${existingExc.id}_m${nextManualCount}`,
        recipients,
        category: 'cancellations',
        eventType: 'class_cancellation_manual',
        title: manualPayload.title,
        body: manualPayload.body,
        url: '/schedule',
        eventId: `manual_${existingExc.id}_m${nextManualCount}`,
        nowMs,
        actionTab: 'schedule',
        classId: existingExc.academicClassId || existingExc.classId,
        sectionId: existingExc.sectionId,
        assignedClass: existingExc.assignedClass,
        subjectId: existingExc.subjectId,
        subjectName: existingExc.subjectName,
        subjectCode: existingExc.subjectCode,
        excludeUid: actor.uid,
        extraFields: {
          exceptionId: existingExc.id,
          occurrenceDate: existingExc.occurrenceDate,
          displayTime: existingExc.displayTime,
          room: existingExc.room,
          teacherName: actor.name,
          cancellationReason: existingExc.cancellationReason,
          cancellationNote: customNote || existingExc.cancellationNote,
        },
      });

      const pushConfigured = isPushVapidConfigured();
      const resolvedPushStatus: NotificationOutboxDoc['pushStatus'] = pushConfigured
        ? fanOutRes.pushSent > 0
          ? 'sent'
          : 'no_subscribers'
        : 'not_configured';

      const manualHistoryEntry: ClassScheduleExceptionHistoryEntry = {
        action: 'manual_alert_sent',
        actorUid: actor.uid,
        actorName: actor.name,
        actorEmail: actor.email,
        actorRole: actor.isAdmin ? 'master_admin' : 'teacher',
        reason: existingExc.cancellationReason || null,
        note: customNote,
        at: nowIso,
        outboxEventId: existingExc.notificationOutboxId || null,
        recipientCount: recipients.length,
      };

      const updatedException: ClassScheduleExceptionDoc = {
        ...existingExc,
        manualAlertCount: nextManualCount,
        history: [...(existingExc.history || []), manualHistoryEntry],
        updatedAt: nowIso,
      };

      await db
        .setDoc('classScheduleExceptions', exceptionId, updatedException, caller.idToken)
        .catch(() => {});

      if (existingExc.notificationOutboxId) {
        const currentOutbox = await db
          .getDoc('notificationOutbox', existingExc.notificationOutboxId, caller.idToken)
          .catch(() => null);
        if (currentOutbox) {
          await db
            .setDoc(
              'notificationOutbox',
              existingExc.notificationOutboxId,
              {
                ...currentOutbox,
                manualAlertCount: nextManualCount,
                pushStatus: resolvedPushStatus,
                pushSentCount: fanOutRes.pushSent,
                pushRemovedCount: fanOutRes.pushRemoved,
                pushConfigured,
                updatedAt: nowIso,
              },
              caller.idToken
            )
            .catch(() => {});
        }
      }

      await db
        .addDoc(
          'auditLogs',
          {
            action: 'Manual Cancellation Alert Pushed',
            performedBy: actor.email,
            actorUid: actor.uid,
            category: 'academic',
            status: 'success',
            details: `${actor.name} pushed manual cancellation alert #${nextManualCount} for ${existingExc.subjectName} (${existingExc.assignedClass}, ${existingExc.occurrenceDate}). In-app: ${fanOutRes.inAppSent}, Push: ${fanOutRes.pushSent}.${customNote ? ` Note: ${customNote}` : ''}`,
            timestamp: nowIso,
          },
          caller.idToken
        )
        .catch(() => {});

      const summary: NotificationDeliverySummary = {
        outboxId: existingExc.notificationOutboxId || `manual_${existingExc.id}_m${nextManualCount}`,
        eventType: 'class_cancelled',
        status: fanOutRes.inAppFailed > 0 ? 'partial_failure' : 'completed',
        totalRecipients: recipients.length,
        deliveredCount: fanOutRes.inAppSent,
        failedCount: fanOutRes.inAppFailed,
        pushStatus: resolvedPushStatus,
        pushSentCount: fanOutRes.pushSent,
        pushRemovedCount: fanOutRes.pushRemoved,
        pushConfigured,
        manualAlertCount: nextManualCount,
        lastError: null,
        canRetry: false,
      };

      res.json({
        success: true,
        exception: updatedException,
        inAppSent: fanOutRes.inAppSent,
        inAppFailed: fanOutRes.inAppFailed,
        pushSent: fanOutRes.pushSent,
        pushRemoved: fanOutRes.pushRemoved,
        pushConfigured,
        manualAlertCount: nextManualCount,
        totalRecipients: recipients.length,
        notificationDelivery: summary,
        message:
          recipients.length > 0
            ? `Cancellation alert #${nextManualCount} sent to ${fanOutRes.inAppSent} recipient${fanOutRes.inAppSent === 1 ? '' : 's'}.`
            : 'Manual cancellation alert logged. No active enrolled students were found in this section.',
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  /**
   * POST /api/class-cancellations/outbox/:eventId/retry
   * Safely retries failed/pending notification delivery without duplicating already-delivered notifications.
   */
  router.post('/outbox/:eventId/retry', async (req: Request, res: Response) => {
    try {
      const caller = await authenticate(req);
      if (!caller) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Authentication is required.');
      }

      const actor = await resolveCallerActor(db, caller);
      const eventId = String(req.params.eventId || '').trim();
      if (!eventId) {
        throw new ApiError(400, 'MISSING_EVENT_ID', 'Outbox event ID is required.');
      }

      const outboxDoc = (await db
        .getDoc('notificationOutbox', eventId, caller.idToken)
        .catch(() => null)) as NotificationOutboxDoc | null;
      if (!outboxDoc) {
        throw new ApiError(404, 'OUTBOX_NOT_FOUND', 'Notification outbox event not found.');
      }

      if (!actor.isAdmin && outboxDoc.teacherUid !== actor.uid && outboxDoc.createdByUid !== actor.uid) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          'Only the owning teacher or Master Admin can retry this notification outbox.'
        );
      }

      const notificationDelivery = await processOutboxDelivery({
        db,
        outboxId: eventId,
        idToken: caller.idToken,
        nowMs: now(),
        chunkSize,
        onBeforeNotificationWrite: options.onBeforeNotificationWrite,
      });

      res.json({
        success: true,
        notificationDelivery,
        message:
          notificationDelivery.failedCount === 0
            ? `All ${notificationDelivery.deliveredCount} student notifications delivered.`
            : `${notificationDelivery.deliveredCount} of ${notificationDelivery.totalRecipients} delivered; ${notificationDelivery.failedCount} still pending retry.`,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  /**
   * GET /api/class-cancellations/history
   * Returns cancellation & restoration audit history for the authenticated teacher (or all for Master Admin).
   */
  router.get('/history', async (req: Request, res: Response) => {
    try {
      const caller = await authenticate(req);
      if (!caller) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Authentication is required.');
      }
      const actor = await resolveCallerActor(db, caller);

      const docs = actor.isAdmin
        ? await db.listDocs('classScheduleExceptions', caller.idToken, 200).catch(() => [])
        : await queryDocsWithFallback(
            db,
            'classScheduleExceptions',
            [{ field: 'teacherUid', value: actor.uid }],
            caller.idToken,
            200
          );

      const history = docs
        .map((d) => ({ ...(d.data as ClassScheduleExceptionDoc), id: d.id }))
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

      res.json({
        success: true,
        history,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  /**
   * GET /api/class-cancellations/student/today
   * Authoritative student today's schedule merged with occurrence exceptions and Smart Next Class resolution.
   */
  router.get('/student/today', async (req: Request, res: Response) => {
    try {
      const caller = await authenticate(req);
      if (!caller) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Authentication is required.');
      }
      const actor = await resolveCallerActor(db, caller);
      const nowMs = now();
      const karachi = getKarachiDateTime(new Date(nowMs));
      const targetDate = isIsoDate(req.query.date)
        ? String(req.query.date).trim()
        : karachi.dateString;

      const assignedClass = String(
        req.query.classId || actor.userDoc?.assignedClass || ''
      ).trim();

      if (!assignedClass) {
        res.json({
          success: true,
          date: targetDate,
          liveState: {
            status: 'none',
            state: 'no_classes_today',
            todayClasses: [],
            todayOccurrences: [],
            hasCancelledToday: false,
            allCancelledToday: false,
          },
        });
        return;
      }

      const cleanId = cleanScheduleClassKey(assignedClass);
      const schedDoc = await db
        .getDoc('schedules', `schedule_${cleanId}`, caller.idToken)
        .catch(() => null);

      const schedule: RecurringSchedule | null =
        schedDoc && schedDoc.status === 'published' && Array.isArray(schedDoc.items)
          ? {
              id: `schedule_${cleanId}`,
              classId: String(schedDoc.classId || assignedClass),
              items: schedDoc.items,
              status: 'published',
              semester: schedDoc.semester,
              startDate: schedDoc.startDate,
              endDate: schedDoc.endDate,
            }
          : null;

      const overrideDocs = await queryDocsWithFallback(
        db,
        'scheduleOverrides',
        [{ field: 'classId', value: schedule?.classId || assignedClass }],
        caller.idToken,
        200
      );
      const overrides: ScheduleOverrideItem[] = overrideDocs.map((d) => ({
        ...(d.data as ScheduleOverrideItem),
        id: d.id,
      }));

      // Evaluate at target date or current Karachi instant
      const evalDate =
        targetDate === karachi.dateString
          ? new Date(nowMs)
          : new Date(`${targetDate}T04:00:00+05:00`);
      const liveState = calculateLiveScheduleState(schedule, overrides, evalDate);

      res.json({
        success: true,
        date: targetDate,
        serverTimeKarachi: karachi.time,
        liveState,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
