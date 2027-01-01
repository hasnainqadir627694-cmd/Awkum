/**
 * Authoritative Server-Side Smart Live Attendance, Temporary Assistant Delegation,
 * CR Review/Confirmation, Previous Class Recovery, and Trusted Teacher WhatsApp
 * Share Resolution Router for AWKUM ClassHub.
 *
 * Mounted at `/api/attendance` in `server.ts`.
 */

import crypto from 'node:crypto';
import express, { Request, Response, Router } from 'express';
import type {
  InvitationVerifiedCaller,
  TeacherInvitationDbAdapter,
  TeacherInvitationTxContext,
} from './teacherInvitationHandler';
import { evaluateMasterAdminAuthorization, sendSanitizedApiError } from './masterAdminAuth';
import {
  ATTENDANCE_INSTITUTION_ID,
  DEFAULT_ATTENDANCE_CUTOFF_HHMM,
  AttendanceActorRole,
  AttendanceAssistantTaskDoc,
  AttendanceAuditEventDoc,
  AttendanceEntryStatus,
  AttendanceGenderScope,
  AttendanceGenderTrackState,
  AttendanceShareHistoryDoc,
  AttendanceShareMethod,
  AttendanceShareStatus,
  DailyAttendanceEntry,
  DailyAttendanceRecordDoc,
  DailyAttendanceRosterMember,
  EligibleAttendanceAssistantCandidate,
  LiveTimetableAttendanceEvaluation,
  PhysicalPresenceConfirmationMethod,
  ResolvedScheduledSessionInfo,
  buildTeacherWhatsAppMessage,
  computeAttendanceEntryCounts,
  computeGenderTrackSummary,
  computeKarachiDayCutoffMs,
  evaluateLiveTimetableAttendanceState,
  formatDisplayDateFromIso,
  getDeterministicDailyAttendanceId,
  getKarachiDateString,
  isAttendanceAssistantTaskEffectivelyActive,
  normalizeAttendanceEntryGender,
  normalizeCutoffHHmm,
  normalizePakistaniWhatsAppNumber,
  sortAttendanceEntries,
} from '../lib/smartAttendancePolicy';
import {
  RecurringSchedule,
  ScheduleOverrideItem,
  WEEKDAY_FULL_NAMES,
  getKarachiDateTime,
  normalizeWeekday,
} from '../lib/scheduleEngine';
import {
  doesStudentBelongToSection,
  formatSectionDisplayLabel,
  normalizeAcademicKey,
} from '../lib/academicStructurePolicy';
import { fanOutNotificationsAndPush } from './pushNotificationHandler';
import {
  formatAttendanceAssistantMinimalPayload,
  formatAttendanceConfirmedMinimalPayload,
} from '../lib/notificationPolicy';

export type SmartAttendanceDbAdapter = TeacherInvitationDbAdapter;
export type SmartAttendanceVerifiedCaller = InvitationVerifiedCaller;

export interface SmartAttendanceHandlerOptions {
  authenticate: (req: Request) => Promise<SmartAttendanceVerifiedCaller | null>;
  db: SmartAttendanceDbAdapter;
  now?: () => number;
}

const MASTER_ADMIN_EMAIL = 'hasnainbuilds724656@gmail.com';
const VALID_PRESENCE_METHODS = new Set<PhysicalPresenceConfirmationMethod>([
  'in_person',
  'phone_call',
  'whatsapp',
  'other',
]);
const VALID_ENTRY_STATUSES = new Set<AttendanceEntryStatus>([
  'present',
  'absent',
  'late',
  'unmarked',
]);
const VALID_SHARE_STATUSES = new Set<AttendanceShareStatus>([
  'not_shared',
  'share_prepared',
  'whatsapp_opened',
  'user_confirmed_sent',
  'share_failed',
]);
const VALID_SHARE_METHODS = new Set<AttendanceShareMethod>([
  'web_share',
  'wa_link',
  'download_only',
]);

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

function cleanScheduleClassId(classId: string): string {
  return String(classId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_');
}

function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

function normalizeEmail(email: unknown): string {
  return String(email || '').trim().toLowerCase();
}

function isMasterAdminEmail(email?: string): boolean {
  return normalizeEmail(email) === MASTER_ADMIN_EMAIL;
}

function isProfileCR(user: Record<string, any> | null | undefined): boolean {
  if (!user) return false;
  if (user.status === 'suspended') return false;
  if (user.role === 'teacher' && user.teacherStatus === 'active') return false;
  if (user.crStatus === 'revoked') return false;
  if (user.crStatus === 'active') return true;
  if (Array.isArray(user.roles) && user.roles.includes('cr')) return true;
  return user.role === 'cr';
}

function isProfileGR(user: Record<string, any> | null | undefined): boolean {
  if (!user) return false;
  if (user.status === 'suspended') return false;
  if (user.role === 'teacher' && user.teacherStatus === 'active') return false;
  if (user.grStatus === 'revoked') return false;
  if (user.grStatus === 'active') return true;
  if (Array.isArray(user.roles) && user.roles.includes('gr')) return true;
  return user.role === 'gr';
}

function filterEntriesByGenderScope(
  entries: Record<string, DailyAttendanceEntry>,
  genderScope?: AttendanceGenderScope | 'all' | null
): Record<string, DailyAttendanceEntry> {
  if (!genderScope || genderScope === 'all') return entries;
  const filtered: Record<string, DailyAttendanceEntry> = {};
  for (const [uid, entry] of Object.entries(entries)) {
    if (normalizeAttendanceEntryGender(entry.gender) === genderScope) {
      filtered[uid] = entry;
    }
  }
  return filtered;
}

function getTrackKeyForGender(genderScope: AttendanceGenderScope): 'maleTrack' | 'femaleTrack' {
  return genderScope === 'female' ? 'femaleTrack' : 'maleTrack';
}

function getTrackState(
  record: DailyAttendanceRecordDoc | null | undefined,
  genderScope: AttendanceGenderScope
): AttendanceGenderTrackState | null {
  if (!record) return null;
  const key = getTrackKeyForGender(genderScope);
  return record[key] || null;
}

function isTrackFinalized(
  record: DailyAttendanceRecordDoc | null | undefined,
  genderScope?: AttendanceGenderScope | 'all' | null
): boolean {
  if (!record) return false;
  if (!genderScope || genderScope === 'all') {
    return Boolean(record.finalized || record.workflowStatus === 'confirmed');
  }
  const track = getTrackState(record, genderScope);
  if (track) return Boolean(track.finalized || track.workflowStatus === 'confirmed');
  if (genderScope === 'female') return false;
  return !record.femaleTrack && Boolean(record.finalized || record.workflowStatus === 'confirmed');
}

function buildTrackStateFromEntries(
  entries: Record<string, DailyAttendanceEntry>,
  gender: AttendanceGenderScope,
  existingTrack?: Partial<AttendanceGenderTrackState> | null,
  fallbackFinalized = false
): AttendanceGenderTrackState {
  const normalizedGender: 'male' | 'female' = gender === 'female' ? 'female' : 'male';
  const counts = computeGenderTrackSummary(entries, normalizedGender);
  const finalized = Boolean(existingTrack?.finalized ?? fallbackFinalized);
  const workflowStatus: AttendanceGenderTrackState['workflowStatus'] =
    existingTrack?.workflowStatus ||
    (finalized ? 'confirmed' : (counts.marked ?? 0) > 0 ? 'in_progress' : 'draft');

  return {
    gender: normalizedGender,
    genderScope: normalizedGender,
    representativeRole: normalizedGender === 'female' ? 'gr' : 'cr',
    workflowStatus,
    finalized,
    finalizedAt: existingTrack?.finalizedAt || '',
    totalEnrolled: counts.totalEnrolled,
    presentCount: counts.presentCount,
    absentCount: counts.absentCount,
    lateCount: counts.lateCount ?? 0,
    unmarkedCount: counts.unmarkedCount ?? 0,
    total: counts.totalEnrolled,
    present: counts.presentCount,
    absent: counts.absentCount,
    late: counts.lateCount ?? 0,
    unmarked: counts.unmarkedCount ?? 0,
    marked: counts.marked ?? 0,
    attendancePercentage: counts.attendancePercentage,
    currentAssistantTaskId: existingTrack?.currentAssistantTaskId ?? null,
    currentAssistantUid: existingTrack?.currentAssistantUid ?? null,
    currentAssistantName: existingTrack?.currentAssistantName ?? null,
    currentAssistantRollNumber: existingTrack?.currentAssistantRollNumber ?? null,
    currentAssistantStatus: existingTrack?.currentAssistantStatus ?? null,
    currentAssistantExpiresAt: existingTrack?.currentAssistantExpiresAt ?? null,
    currentAssistantExpiresAtMs: existingTrack?.currentAssistantExpiresAtMs ?? null,
    submittedByUid: existingTrack?.submittedByUid ?? null,
    submittedByName: existingTrack?.submittedByName ?? null,
    submittedAt: existingTrack?.submittedAt ?? null,
    confirmedByUid: existingTrack?.confirmedByUid ?? null,
    confirmedByName: existingTrack?.confirmedByName ?? null,
    confirmedByEmail: existingTrack?.confirmedByEmail ?? null,
    confirmedAt: existingTrack?.confirmedAt ?? null,
  };
}

function computeCombinedFinalizedState(
  maleTrack: AttendanceGenderTrackState,
  femaleTrack: AttendanceGenderTrackState
): boolean {
  const maleNeeded = maleTrack.totalEnrolled > 0;
  const femaleNeeded = femaleTrack.totalEnrolled > 0;
  if (!maleNeeded && !femaleNeeded) {
    return Boolean(maleTrack.finalized || femaleTrack.finalized);
  }
  return (!maleNeeded || maleTrack.finalized) && (!femaleNeeded || femaleTrack.finalized);
}

function extractAssignedClassFromUser(user: Record<string, any> | null | undefined): string {
  if (!user) return '';
  if (typeof user.assignedClass === 'string' && user.assignedClass.trim()) {
    return user.assignedClass.trim();
  }
  if (user.className && user.sectionName) {
    return formatSectionDisplayLabel(String(user.className), String(user.sectionName));
  }
  return '';
}

function buildSectionScopeFromProfile(user: Record<string, any>) {
  const assignedClass = extractAssignedClassFromUser(user);
  return {
    assignedClass,
    classId: String(user.classId || ''),
    className: String(user.className || assignedClass || ''),
    sectionId: String(user.sectionId || ''),
    sectionName: String(user.sectionName || ''),
    academicSession: user.academicSession ? String(user.academicSession) : null,
  };
}

function scopesMatchSection(
  a: { sectionId?: string; assignedClass?: string; className?: string; sectionName?: string },
  b: { sectionId?: string; assignedClass?: string; className?: string; sectionName?: string }
): boolean {
  if (a.sectionId && b.sectionId) {
    return a.sectionId === b.sectionId;
  }
  const keyA = normalizeAcademicKey(
    a.assignedClass || (a.className && a.sectionName ? `${a.className} ${a.sectionName}` : '')
  );
  const keyB = normalizeAcademicKey(
    b.assignedClass || (b.className && b.sectionName ? `${b.className} ${b.sectionName}` : '')
  );
  return Boolean(keyA && keyB && keyA === keyB);
}

async function patchDocSafe(
  db: SmartAttendanceDbAdapter,
  col: string,
  docId: string,
  fields: Record<string, any>,
  idToken: string
): Promise<void> {
  if (typeof db.patchDoc === 'function') {
    await db.patchDoc(col, docId, fields, idToken);
    return;
  }
  const existing = (await db.getDoc(col, docId, idToken).catch(() => null)) || {};
  await db.setDoc(col, docId, { ...existing, ...fields }, idToken);
}

async function txPatchDocSafe(
  tx: TeacherInvitationTxContext,
  col: string,
  docId: string,
  fields: Record<string, any>
): Promise<void> {
  if (typeof tx.patchDoc === 'function') {
    await tx.patchDoc(col, docId, fields);
    return;
  }
  const existing = (await tx.getDoc(col, docId)) || {};
  await tx.setDoc(col, docId, { ...existing, ...fields });
}

async function queryDocsWithFallback(
  db: SmartAttendanceDbAdapter,
  col: string,
  filters: Array<{ field: string; op?: 'EQUAL' | 'NOT_EQUAL' | 'IN'; value: any }>,
  idToken: string,
  maxDocs = 500
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  try {
    if (typeof db.queryDocs === 'function') {
      return await db.queryDocs(col, filters, idToken, maxDocs);
    }
    throw new Error('queryDocs unavailable');
  } catch {
    const all = await db.listDocs(col, idToken, Math.max(maxDocs, 1000)).catch(() => []);
    return all
      .filter((doc) =>
        filters.every((f) => {
          const val = doc.data?.[f.field];
          if (!f.op || f.op === 'EQUAL') return val === f.value;
          if (f.op === 'NOT_EQUAL') return val !== f.value;
          if (f.op === 'IN') return Array.isArray(f.value) && f.value.includes(val);
          return true;
        })
      )
      .slice(0, maxDocs);
  }
}

async function loadUserProfile(
  db: SmartAttendanceDbAdapter,
  uid: string,
  email: string | undefined,
  idToken: string
): Promise<Record<string, any> | null> {
  const byUid = await db.getDoc('users', uid, idToken).catch(() => null);
  if (byUid) {
    return { ...byUid, uid: String(byUid.uid || uid) };
  }
  const cleanEmail = normalizeEmail(email);
  if (cleanEmail) {
    const matches = await queryDocsWithFallback(
      db,
      'users',
      [{ field: 'email', value: cleanEmail }],
      idToken,
      5
    );
    if (matches[0]) {
      return { ...matches[0].data, uid: String(matches[0].data.uid || matches[0].id) };
    }
  }
  return null;
}

async function isCallerMasterAdmin(
  db: SmartAttendanceDbAdapter,
  caller: SmartAttendanceVerifiedCaller
): Promise<boolean> {
  const verdict = await evaluateMasterAdminAuthorization({
    caller,
    getDoc: db.getDoc,
  });
  return verdict.allowed;
}

interface ResolvedRepresentativeScope {
  isCR: boolean;
  isGR: boolean;
  role: 'cr' | 'gr';
  genderScope: AttendanceGenderScope;
  assignedClass: string;
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  academicSession: string | null;
}

async function resolveActiveRepresentativeScope(
  db: SmartAttendanceDbAdapter,
  caller: SmartAttendanceVerifiedCaller,
  callerProfile: Record<string, any> | null
): Promise<ResolvedRepresentativeScope | null> {
  if (!callerProfile || callerProfile.status === 'suspended') return null;

  // 1. Check authoritative crAssignments collection first
  const [crByUid, grByUid] = await Promise.all([
    queryDocsWithFallback(
      db,
      'crAssignments',
      [{ field: 'uid', value: caller.uid }],
      caller.idToken,
      20
    ),
    queryDocsWithFallback(
      db,
      'grAssignments',
      [{ field: 'uid', value: caller.uid }],
      caller.idToken,
      20
    ),
  ]);

  const [crByEmail, grByEmail] = await Promise.all([
    crByUid.length === 0 && caller.email
      ? queryDocsWithFallback(
          db,
          'crAssignments',
          [{ field: 'email', value: normalizeEmail(caller.email) }],
          caller.idToken,
          20
        )
      : Promise.resolve([]),
    grByUid.length === 0 && caller.email
      ? queryDocsWithFallback(
          db,
          'grAssignments',
          [{ field: 'email', value: normalizeEmail(caller.email) }],
          caller.idToken,
          20
        )
      : Promise.resolve([]),
  ]);

  const allCrAssignments = [...crByUid, ...crByEmail];
  const activeCrAssignment = allCrAssignments.find((a) => a.data?.status === 'active');

  if (activeCrAssignment) {
    const d = activeCrAssignment.data;
    const assignedClass =
      String(d.assignedClass || '').trim() ||
      (d.className && d.sectionName
        ? formatSectionDisplayLabel(String(d.className), String(d.sectionName))
        : extractAssignedClassFromUser(callerProfile));
    if (assignedClass) {
      return {
        isCR: true,
        isGR: false,
        role: 'cr',
        genderScope: 'male',
        assignedClass,
        classId: String(d.classId || callerProfile.classId || ''),
        className: String(d.className || callerProfile.className || assignedClass),
        sectionId: String(d.sectionId || callerProfile.sectionId || ''),
        sectionName: String(d.sectionName || callerProfile.sectionName || ''),
        academicSession: d.academicSession || callerProfile.academicSession || null,
      };
    }
  }

  const allGrAssignments = [...grByUid, ...grByEmail];
  const activeGrAssignment = allGrAssignments.find((a) => a.data?.status === 'active');

  if (activeGrAssignment) {
    const d = activeGrAssignment.data;
    const assignedClass =
      String(d.assignedClass || '').trim() ||
      (d.className && d.sectionName
        ? formatSectionDisplayLabel(String(d.className), String(d.sectionName))
        : extractAssignedClassFromUser(callerProfile));
    if (assignedClass) {
      return {
        isCR: false,
        isGR: true,
        role: 'gr',
        genderScope: 'female',
        assignedClass,
        classId: String(d.classId || callerProfile.classId || ''),
        className: String(d.className || callerProfile.className || assignedClass),
        sectionId: String(d.sectionId || callerProfile.sectionId || ''),
        sectionName: String(d.sectionName || callerProfile.sectionName || ''),
        academicSession: d.academicSession || callerProfile.academicSession || null,
      };
    }
  }

  // Fallback to authoritative users/{uid} when no explicit revoked assignment doc blocks it
  const crExplicitlyRevoked =
    allCrAssignments.length > 0 && allCrAssignments.every((a) => a.data?.status === 'revoked');
  const grExplicitlyRevoked =
    allGrAssignments.length > 0 && allGrAssignments.every((a) => a.data?.status === 'revoked');

  if (!crExplicitlyRevoked && isProfileCR(callerProfile)) {
    const scope = buildSectionScopeFromProfile(callerProfile);
    if (scope.assignedClass || scope.sectionId) {
      return {
        isCR: true,
        isGR: false,
        role: 'cr',
        genderScope: 'male',
        ...scope,
      };
    }
  }

  if (!grExplicitlyRevoked && isProfileGR(callerProfile)) {
    const scope = buildSectionScopeFromProfile(callerProfile);
    if (scope.assignedClass || scope.sectionId) {
      return {
        isCR: false,
        isGR: true,
        role: 'gr',
        genderScope: 'female',
        ...scope,
      };
    }
  }

  return null;
}

const resolveActiveCRScope = resolveActiveRepresentativeScope;

async function resolveSectionRoster(
  db: SmartAttendanceDbAdapter,
  sectionScope: {
    assignedClass: string;
    classId?: string;
    className?: string;
    sectionId?: string;
    sectionName?: string;
  },
  idToken: string
): Promise<
  Array<
    DailyAttendanceRosterMember & {
      isCR: boolean;
      isGR: boolean;
      gender: AttendanceGenderScope;
      classId: string;
      className: string;
      sectionId: string;
      sectionName: string;
      assignedClass: string;
    }
  >
> {
  const [enrollments, users] = await Promise.all([
    sectionScope.sectionId
      ? queryDocsWithFallback(
          db,
          'studentEnrollments',
          [
            { field: 'sectionId', value: sectionScope.sectionId },
            { field: 'status', value: 'active' },
          ],
          idToken,
          1000
        )
      : queryDocsWithFallback(
          db,
          'studentEnrollments',
          [{ field: 'status', value: 'active' }],
          idToken,
          1000
        ),
    db.listDocs('users', idToken, 2000).catch(() => []),
  ]);

  const userByUid = new Map<string, Record<string, any>>();
  for (const u of users) {
    const uid = String(u.data?.uid || u.id);
    userByUid.set(uid, { ...u.data, uid, id: u.id });
  }

  const resultsByUid = new Map<
    string,
    DailyAttendanceRosterMember & {
      isCR: boolean;
      isGR: boolean;
      gender: AttendanceGenderScope;
      classId: string;
      className: string;
      sectionId: string;
      sectionName: string;
      assignedClass: string;
    }
  >();

  // 1. Prefer authoritative active studentEnrollments
  for (const enr of enrollments) {
    const e = enr.data;
    if (e.status !== 'active') continue;
    if (sectionScope.sectionId && e.sectionId && e.sectionId !== sectionScope.sectionId) {
      continue;
    }
    const uid = String(e.studentUid || '').trim();
    if (!uid) continue;

    const u = userByUid.get(uid);
    if (u) {
      if (u.status === 'suspended') continue;
      if (u.role === 'admin' || u.role === 'master_admin' || isMasterAdminEmail(u.email)) continue;
      if (u.role === 'teacher' && u.teacherStatus === 'active') continue;
    }

    const memberAssignedClass =
      String(e.assignedClass || '').trim() ||
      (e.className && e.sectionName
        ? formatSectionDisplayLabel(String(e.className), String(e.sectionName))
        : sectionScope.assignedClass);

    if (
      !sectionScope.sectionId &&
      sectionScope.assignedClass &&
      normalizeAcademicKey(memberAssignedClass) !== normalizeAcademicKey(sectionScope.assignedClass)
    ) {
      continue;
    }

    resultsByUid.set(uid, {
      studentUid: uid,
      enrollmentId: enr.id,
      studentName: String(u?.name || e.studentName || 'Student'),
      rollNumber: String(u?.rollNumber || u?.id || e.rollNumber || uid),
      studentEmail: String(u?.email || e.studentEmail || ''),
      gender: normalizeAttendanceEntryGender(u?.gender ?? e.gender),
      isCR: isProfileCR(u),
      isGR: isProfileGR(u),
      classId: String(e.classId || sectionScope.classId || ''),
      className: String(e.className || sectionScope.className || sectionScope.assignedClass),
      sectionId: String(e.sectionId || sectionScope.sectionId || ''),
      sectionName: String(e.sectionName || sectionScope.sectionName || ''),
      assignedClass: memberAssignedClass,
    });
  }

  // 2. Include matching active student users whose enrollment doc may predate studentEnrollments migration
  for (const [uid, u] of userByUid.entries()) {
    if (resultsByUid.has(uid)) continue;
    if (u.status === 'suspended') continue;
    if (u.role === 'admin' || u.role === 'master_admin' || isMasterAdminEmail(u.email)) continue;
    if (u.role === 'teacher' && u.teacherStatus === 'active') continue;

    const matches = doesStudentBelongToSection({
      user: {
        uid,
        role: u.role,
        roles: u.roles,
        status: u.status,
        teacherStatus: u.teacherStatus,
        sectionId: u.sectionId,
        classId: u.classId,
        className: u.className,
        sectionName: u.sectionName,
        assignedClass: u.assignedClass,
      },
      activeEnrollment: null,
      targetSection: {
        sectionId: sectionScope.sectionId || undefined,
        classId: sectionScope.classId || undefined,
        className: sectionScope.className || undefined,
        sectionName: sectionScope.sectionName || undefined,
        sectionLabel: sectionScope.assignedClass || undefined,
      },
    });

    if (!matches) continue;

    resultsByUid.set(uid, {
      studentUid: uid,
      enrollmentId: `legacy_${uid}`,
      studentName: String(u.name || 'Student'),
      rollNumber: String(u.studentId || u.rollNumber || u.id || uid),
      studentEmail: String(u.email || ''),
      gender: normalizeAttendanceEntryGender(u.gender),
      isCR: isProfileCR(u),
      isGR: isProfileGR(u),
      classId: String(u.classId || sectionScope.classId || ''),
      className: String(u.className || sectionScope.className || sectionScope.assignedClass),
      sectionId: String(u.sectionId || sectionScope.sectionId || ''),
      sectionName: String(u.sectionName || sectionScope.sectionName || ''),
      assignedClass: extractAssignedClassFromUser(u) || sectionScope.assignedClass,
    });
  }

  return sortAttendanceEntries(Array.from(resultsByUid.values()));
}

async function loadPublishedScheduleAndOverrides(
  db: SmartAttendanceDbAdapter,
  assignedClass: string,
  idToken: string
): Promise<{
  schedule: RecurringSchedule | null;
  overrides: ScheduleOverrideItem[];
}> {
  const cleanId = cleanScheduleClassId(assignedClass);
  const scheduleDoc = await db
    .getDoc('schedules', `schedule_${cleanId}`, idToken)
    .catch(() => null);

  let schedule: RecurringSchedule | null = null;
  if (scheduleDoc && scheduleDoc.status === 'published' && Array.isArray(scheduleDoc.items)) {
    schedule = {
      id: `schedule_${cleanId}`,
      classId: String(scheduleDoc.classId || assignedClass),
      semester: String(scheduleDoc.semester || 'Fall 2026'),
      startDate: String(scheduleDoc.startDate || '2026-01-01'),
      endDate: String(scheduleDoc.endDate || '2027-12-31'),
      status: 'published',
      publishedVersion: Number(scheduleDoc.publishedVersion || 1),
      publishedAt: scheduleDoc.publishedAt ? String(scheduleDoc.publishedAt) : undefined,
      items: scheduleDoc.items.map((item: any) => ({
        ...item,
        day: normalizeWeekday(item.day),
      })),
      activeDays: scheduleDoc.activeDays || [],
      notes: scheduleDoc.notes || '',
      createdAt: String(scheduleDoc.createdAt || ''),
      updatedAt: String(scheduleDoc.updatedAt || ''),
    };
  }

  const overrideDocs = await queryDocsWithFallback(
    db,
    'scheduleOverrides',
    [{ field: 'classId', value: assignedClass }],
    idToken,
    200
  );
  const overrides: ScheduleOverrideItem[] = overrideDocs
    .filter((d) => {
      const t = String(d.data.type || '').toLowerCase();
      return t === 'cancelled' || t === 'cancel' || t === 'rescheduled' || t === 'reschedule';
    })
    .map((d) => {
      const t = String(d.data.type || '').toLowerCase();
      return {
        id: d.id,
        classId: String(d.data.classId || assignedClass),
        date: String(d.data.date || ''),
        entryId: String(d.data.entryId || ''),
        type: t === 'cancelled' || t === 'cancel' ? 'cancelled' : 'rescheduled',
        rescheduledStartTime: d.data.rescheduledStartTime,
        rescheduledEndTime: d.data.rescheduledEndTime,
        rescheduledRoom: d.data.rescheduledRoom,
        rescheduledTeacher: d.data.rescheduledTeacher,
        reason: d.data.reason,
        cancellationReason: d.data.cancellationReason ?? d.data.reason ?? null,
        cancellationNote: d.data.cancellationNote ?? null,
        exceptionId: d.data.exceptionId || d.id,
        createdAt: String(d.data.createdAt || ''),
        createdBy: d.data.createdBy || { uid: '', email: '', name: '' },
      };
    });

  return { schedule, overrides };
}

async function loadAttendanceCutoffConfig(
  db: SmartAttendanceDbAdapter,
  idToken: string
): Promise<string> {
  const cfg = await db.getDoc('config', 'attendancePolicy', idToken).catch(() => null);
  return normalizeCutoffHHmm(cfg?.cutoffTimeKarachi || DEFAULT_ATTENDANCE_CUTOFF_HHMM);
}

function buildBackwardCompatibleRecordsMap(
  entries: Record<string, DailyAttendanceEntry>,
  includeOnlyMarked = true
): DailyAttendanceRecordDoc['records'] {
  const records: DailyAttendanceRecordDoc['records'] = {};
  for (const entry of Object.values(entries)) {
    if (includeOnlyMarked && entry.status === 'unmarked') continue;
    const legacyStatus: 'present' | 'absent' = entry.status === 'absent' ? 'absent' : 'present';
    const key = entry.rollNumber || entry.studentUid;
    records[key] = {
      studentId: entry.studentUid,
      studentUid: entry.studentUid,
      studentName: entry.studentName,
      studentEmail: entry.studentEmail || '',
      rollNumber: entry.rollNumber,
      gender: normalizeAttendanceEntryGender(entry.gender),
      status: legacyStatus,
      ...(entry.notes ? { notes: entry.notes } : {}),
    };
  }
  return records;
}

function buildInitialDailyAttendanceRecord(params: {
  recordId: string;
  assignedClass: string;
  academicClassId?: string;
  className: string;
  sectionId: string;
  sectionName: string;
  academicSession?: string | null;
  attendanceDate: string;
  dayOfWeek: string;
  cutoffHHmm: string;
  cutoffAtMs: number;
  roster: DailyAttendanceRosterMember[];
  sourceSession: ResolvedScheduledSessionInfo | null;
  actorUid: string;
  actorName: string;
  actorEmail: string;
  nowIso: string;
}): DailyAttendanceRecordDoc {
  const entries: Record<string, DailyAttendanceEntry> = {};
  for (const m of params.roster) {
    entries[m.studentUid] = {
      studentUid: m.studentUid,
      enrollmentId: m.enrollmentId,
      studentName: m.studentName,
      rollNumber: m.rollNumber,
      studentEmail: m.studentEmail || '',
      gender: normalizeAttendanceEntryGender(m.gender),
      status: 'unmarked',
      markedByUid: null,
      markedByName: null,
      markedByRole: null,
      markedAt: null,
      updatedByUid: null,
      updatedByName: null,
      updatedAt: null,
      revision: 0,
    };
  }
  const counts = computeAttendanceEntryCounts(entries);
  const maleTrack = buildTrackStateFromEntries(entries, 'male');
  const femaleTrack = buildTrackStateFromEntries(entries, 'female');
  const src = params.sourceSession;

  return {
    id: params.recordId,
    institutionId: ATTENDANCE_INSTITUTION_ID,
    classId: params.assignedClass,
    academicClassId: params.academicClassId || '',
    className: params.className || params.assignedClass,
    sectionId: params.sectionId || '',
    sectionName: params.sectionName || '',
    assignedClass: params.assignedClass,
    academicSession: params.academicSession || null,
    date: params.attendanceDate,
    attendanceDate: params.attendanceDate,
    displayDate: formatDisplayDateFromIso(params.attendanceDate),
    dayOfWeek: params.dayOfWeek,
    sourceScheduledSessionId: src?.scheduledSessionId || null,
    sourceSubjectId: src?.subjectId || null,
    sourceSubjectName: src?.subjectName || null,
    sourceSubjectCode: src?.subjectCode || null,
    sourceTeacherUid: src?.teacherUid || null,
    sourceTeacherAssignmentId: src?.teacherAssignmentId || null,
    sourceTeacherName: src?.teacherName || null,
    sourceRoom: src?.room || null,
    sourceStartTime: src?.startTime || null,
    sourceEndTime: src?.endTime || null,
    sourceDisplayTime: src?.displayTime || null,
    subjectId: src?.subjectId || undefined,
    subjectName: src?.subjectName || undefined,
    subjectCode: src?.subjectCode || undefined,
    teacherName: src?.teacherName || undefined,
    room: src?.room || undefined,
    startTime: src?.startTime || undefined,
    endTime: src?.endTime || undefined,
    displayTime: src?.displayTime || undefined,
    occurrenceId: src?.entryId || undefined,
    status: 'pending',
    workflowStatus: 'draft',
    finalized: false,
    finalizedAt: '',
    rosterSnapshot: params.roster.map((m) => ({
      ...m,
      gender: normalizeAttendanceEntryGender(m.gender),
    })),
    entries,
    records: {},
    totalEnrolled: counts.total,
    presentCount: counts.present,
    absentCount: counts.absent,
    lateCount: counts.late,
    unmarkedCount: counts.unmarked,
    attendancePercentage: counts.attendancePercentage,
    maleTrack,
    femaleTrack,
    currentAssistantTaskId: null,
    currentAssistantUid: null,
    currentAssistantName: null,
    currentAssistantRollNumber: null,
    currentAssistantStatus: null,
    currentAssistantExpiresAt: null,
    currentAssistantExpiresAtMs: null,
    recordedByUid: params.actorUid,
    recordedByName: params.actorName,
    recordedByEmail: params.actorEmail,
    submittedByUid: null,
    submittedByName: null,
    submittedAt: null,
    confirmedByUid: null,
    confirmedByName: null,
    confirmedByEmail: null,
    confirmedAt: null,
    shareStatus: 'not_shared',
    lastSharedAt: null,
    lastSharedByUid: null,
    lastSharedByName: null,
    lastSharedByRole: null,
    lastSharedTeacherUid: null,
    lastSharedTeacherName: null,
    cutoffTimeKarachi: params.cutoffHHmm,
    cutoffAtMs: params.cutoffAtMs,
    revision: 1,
    pdfReportStatus: 'pending',
    createdAt: params.nowIso,
    updatedAt: params.nowIso,
  };
}

function hydrateDailyRecordFromRaw(raw: Record<string, any>, fallbackId: string): DailyAttendanceRecordDoc {
  const entries: Record<string, DailyAttendanceEntry> = {};
  if (raw.entries && typeof raw.entries === 'object') {
    for (const [uid, entry] of Object.entries<any>(raw.entries)) {
      entries[uid] = {
        ...entry,
        gender: normalizeAttendanceEntryGender(entry?.gender),
      };
    }
  }

  // Backward compatibility if a legacy attendanceSessions doc only has `records` (rollNumber keyed)
  if (Object.keys(entries).length === 0 && raw.records && typeof raw.records === 'object') {
    for (const [rollKey, rec] of Object.entries<any>(raw.records)) {
      const uid = String(rec.studentUid || rec.studentId || rollKey);
      entries[uid] = {
        studentUid: uid,
        enrollmentId: `legacy_${uid}`,
        studentName: String(rec.studentName || 'Student'),
        rollNumber: String(rec.rollNumber || rollKey),
        studentEmail: String(rec.studentEmail || ''),
        gender: normalizeAttendanceEntryGender(rec.gender),
        status: rec.status === 'absent' ? 'absent' : 'present',
        markedByUid: raw.recordedByUid || null,
        markedByName: raw.recordedByName || null,
        markedByRole: 'cr',
        markedAt: raw.finalizedAt || raw.createdAt || null,
        updatedByUid: null,
        updatedByName: null,
        updatedAt: null,
        revision: 1,
        notes: rec.notes,
      };
    }
  }

  const counts = computeAttendanceEntryCounts(entries);
  const attendanceDate = String(raw.attendanceDate || raw.date || '');
  const cutoffTimeKarachi = normalizeCutoffHHmm(raw.cutoffTimeKarachi);
  const cutoffAtMs =
    typeof raw.cutoffAtMs === 'number' && Number.isFinite(raw.cutoffAtMs)
      ? raw.cutoffAtMs
      : computeKarachiDayCutoffMs(attendanceDate, cutoffTimeKarachi);

  const workflowStatus: DailyAttendanceRecordDoc['workflowStatus'] =
    raw.workflowStatus ||
    (raw.finalized || raw.status === 'done' ? 'confirmed' : counts.marked > 0 ? 'in_progress' : 'draft');

  const isLegacyFinalized = workflowStatus === 'confirmed' || Boolean(raw.finalized);
  const maleTrack = buildTrackStateFromEntries(
    entries,
    'male',
    raw.maleTrack ||
      (raw.currentAssistantTaskId && !raw.femaleTrack
        ? {
            workflowStatus,
            finalized: isLegacyFinalized,
            finalizedAt: String(raw.finalizedAt || raw.confirmedAt || ''),
            currentAssistantTaskId: raw.currentAssistantTaskId || null,
            currentAssistantUid: raw.currentAssistantUid || null,
            currentAssistantName: raw.currentAssistantName || null,
            currentAssistantRollNumber: raw.currentAssistantRollNumber || null,
            currentAssistantStatus: raw.currentAssistantStatus || null,
            currentAssistantExpiresAt: raw.currentAssistantExpiresAt || null,
            currentAssistantExpiresAtMs:
              typeof raw.currentAssistantExpiresAtMs === 'number' ? raw.currentAssistantExpiresAtMs : null,
            submittedByUid: raw.submittedByUid || null,
            submittedByName: raw.submittedByName || null,
            submittedAt: raw.submittedAt || null,
            confirmedByUid: raw.confirmedByUid || null,
            confirmedByName: raw.confirmedByName || null,
            confirmedByEmail: raw.confirmedByEmail || null,
            confirmedAt: raw.confirmedAt || null,
          }
        : undefined),
    isLegacyFinalized
  );
  const femaleTrack = buildTrackStateFromEntries(
    entries,
    'female',
    raw.femaleTrack || undefined,
    raw.femaleTrack ? Boolean(raw.femaleTrack.finalized) : isLegacyFinalized && computeGenderTrackSummary(entries, 'female').total === 0
  );

  return {
    id: String(raw.id || fallbackId),
    institutionId: String(raw.institutionId || ATTENDANCE_INSTITUTION_ID),
    classId: String(raw.classId || raw.assignedClass || ''),
    academicClassId: raw.academicClassId ? String(raw.academicClassId) : '',
    className: String(raw.className || raw.classId || ''),
    sectionId: String(raw.sectionId || ''),
    sectionName: String(raw.sectionName || ''),
    assignedClass: String(raw.assignedClass || raw.classId || ''),
    academicSession: raw.academicSession || null,
    date: attendanceDate,
    attendanceDate,
    displayDate: String(raw.displayDate || formatDisplayDateFromIso(attendanceDate)),
    dayOfWeek: String(raw.dayOfWeek || ''),
    sourceScheduledSessionId: raw.sourceScheduledSessionId || null,
    sourceSubjectId: raw.sourceSubjectId || raw.subjectId || null,
    sourceSubjectName: raw.sourceSubjectName || raw.subjectName || null,
    sourceSubjectCode: raw.sourceSubjectCode || raw.subjectCode || null,
    sourceTeacherUid: raw.sourceTeacherUid || null,
    sourceTeacherAssignmentId: raw.sourceTeacherAssignmentId || null,
    sourceTeacherName: raw.sourceTeacherName || raw.teacherName || null,
    sourceRoom: raw.sourceRoom || raw.room || null,
    sourceStartTime: raw.sourceStartTime || raw.startTime || null,
    sourceEndTime: raw.sourceEndTime || raw.endTime || null,
    sourceDisplayTime: raw.sourceDisplayTime || raw.displayTime || null,
    subjectId: raw.subjectId || raw.sourceSubjectId || undefined,
    subjectName: raw.subjectName || raw.sourceSubjectName || undefined,
    subjectCode: raw.subjectCode || raw.sourceSubjectCode || undefined,
    teacherName: raw.teacherName || raw.sourceTeacherName || undefined,
    room: raw.room || raw.sourceRoom || undefined,
    startTime: raw.startTime || raw.sourceStartTime || undefined,
    endTime: raw.endTime || raw.sourceEndTime || undefined,
    displayTime: raw.displayTime || raw.sourceDisplayTime || undefined,
    occurrenceId: raw.occurrenceId || undefined,
    status: workflowStatus === 'confirmed' ? 'done' : raw.status || 'pending',
    workflowStatus,
    finalized: workflowStatus === 'confirmed' || Boolean(raw.finalized),
    finalizedAt: String(raw.finalizedAt || raw.confirmedAt || ''),
    rosterSnapshot: Array.isArray(raw.rosterSnapshot)
      ? raw.rosterSnapshot.map((m: any) => ({
          ...m,
          gender: normalizeAttendanceEntryGender(m?.gender),
        }))
      : Object.values(entries).map((e) => ({
          studentUid: e.studentUid,
          enrollmentId: e.enrollmentId,
          studentName: e.studentName,
          rollNumber: e.rollNumber,
          studentEmail: e.studentEmail,
          gender: normalizeAttendanceEntryGender(e.gender),
        })),
    entries,
    records: raw.records || buildBackwardCompatibleRecordsMap(entries, true),
    totalEnrolled: counts.total,
    presentCount: counts.present,
    absentCount: counts.absent,
    lateCount: counts.late,
    unmarkedCount: counts.unmarked,
    attendancePercentage: counts.attendancePercentage,
    maleTrack,
    femaleTrack,
    currentAssistantTaskId: raw.currentAssistantTaskId || null,
    currentAssistantUid: raw.currentAssistantUid || null,
    currentAssistantName: raw.currentAssistantName || null,
    currentAssistantRollNumber: raw.currentAssistantRollNumber || null,
    currentAssistantStatus: raw.currentAssistantStatus || null,
    currentAssistantExpiresAt: raw.currentAssistantExpiresAt || null,
    currentAssistantExpiresAtMs:
      typeof raw.currentAssistantExpiresAtMs === 'number' ? raw.currentAssistantExpiresAtMs : null,
    recordedByUid: String(raw.recordedByUid || ''),
    recordedByName: String(raw.recordedByName || ''),
    recordedByEmail: String(raw.recordedByEmail || ''),
    submittedByUid: raw.submittedByUid || null,
    submittedByName: raw.submittedByName || null,
    submittedAt: raw.submittedAt || null,
    confirmedByUid: raw.confirmedByUid || null,
    confirmedByName: raw.confirmedByName || null,
    confirmedByEmail: raw.confirmedByEmail || null,
    confirmedAt: raw.confirmedAt || null,
    shareStatus: raw.shareStatus || 'not_shared',
    lastSharedAt: raw.lastSharedAt || null,
    lastSharedByUid: raw.lastSharedByUid || null,
    lastSharedByName: raw.lastSharedByName || null,
    lastSharedByRole: raw.lastSharedByRole || null,
    lastSharedTeacherUid: raw.lastSharedTeacherUid || null,
    lastSharedTeacherName: raw.lastSharedTeacherName || null,
    cutoffTimeKarachi,
    cutoffAtMs,
    revision: Number(raw.revision || 1),
    pdfReportStatus: raw.pdfReportStatus || 'pending',
    createdAt: String(raw.createdAt || ''),
    updatedAt: String(raw.updatedAt || ''),
  };
}

async function expireTaskIfNeeded(
  db: SmartAttendanceDbAdapter,
  task: AttendanceAssistantTaskDoc,
  nowMs: number,
  idToken: string
): Promise<AttendanceAssistantTaskDoc> {
  if (
    (task.status === 'active' || task.status === 'in_progress') &&
    typeof task.expiresAtMs === 'number' &&
    nowMs > task.expiresAtMs
  ) {
    const nowIso = new Date(nowMs).toISOString();
    const expiredTask: AttendanceAssistantTaskDoc = {
      ...task,
      status: 'expired',
      updatedAt: nowIso,
    };
    await patchDocSafe(
      db,
      'attendanceAssistantTasks',
      task.id,
      {
        status: 'expired',
        updatedAt: nowIso,
      },
      idToken
    ).catch(() => {});

    // Update parent record pointer cleanly without auto-completing or auto-marking absent
    if (task.attendanceRecordId) {
      const recRaw = await db
        .getDoc('attendanceSessions', task.attendanceRecordId, idToken)
        .catch(() => null);
      if (recRaw) {
        const taskGenderScope: AttendanceGenderScope = task.genderScope === 'female' ? 'female' : 'male';
        const trackKey = getTrackKeyForGender(taskGenderScope);
        const existingTrack = recRaw[trackKey];
        const patch: Record<string, any> = {};
        if (existingTrack && existingTrack.currentAssistantTaskId === task.id && !existingTrack.finalized) {
          patch[trackKey] = {
            ...existingTrack,
            currentAssistantStatus: 'expired',
            workflowStatus:
              existingTrack.workflowStatus === 'confirmed'
                ? 'confirmed'
                : nowMs > Number(recRaw.cutoffAtMs || task.expiresAtMs)
                ? 'expired_incomplete'
                : existingTrack.workflowStatus,
          };
        }
        if (recRaw.currentAssistantTaskId === task.id && !recRaw.finalized) {
          patch.currentAssistantStatus = 'expired';
          patch.workflowStatus =
            recRaw.workflowStatus === 'confirmed'
              ? 'confirmed'
              : nowMs > Number(recRaw.cutoffAtMs || task.expiresAtMs)
              ? 'expired_incomplete'
              : recRaw.workflowStatus;
        }
        if (Object.keys(patch).length > 0) {
          patch.updatedAt = nowIso;
          await patchDocSafe(db, 'attendanceSessions', task.attendanceRecordId, patch, idToken).catch(() => {});
        }
      }
    }

    const auditId = generateId('ataud');
    await db
      .setDoc(
        'attendanceAudit',
        auditId,
        {
          id: auditId,
          attendanceRecordId: task.attendanceRecordId,
          attendanceDate: task.attendanceDate,
          classId: task.classId,
          sectionId: task.sectionId,
          actorUid: 'system',
          actorName: 'Attendance Cutoff Policy',
          actorRole: 'system',
          operation: 'assistant_task_expired',
          taskId: task.id,
          details: `Temporary attendance assistant task for ${task.assistantName} (${task.assistantRollNumber}) expired after attendance-day cutoff (${task.expiresAt}).`,
          createdAt: nowIso,
        } satisfies AttendanceAuditEventDoc,
        idToken
      )
      .catch(() => {});

    return expiredTask;
  }
  return task;
}

/**
 * Resolves the authoritative scheduled teacher and their verified WhatsApp number
 * strictly on the server via scheduledSession -> subjectTeacherAssignments / subjects / users / teacherProfiles.
 * NEVER trusts client-supplied phone numbers or guesses from arbitrary subject name strings alone.
 */
async function resolveAuthoritativeTeacherContact(params: {
  db: SmartAttendanceDbAdapter;
  idToken: string;
  sectionScope: { assignedClass: string; sectionId?: string };
  scheduledSession: ResolvedScheduledSessionInfo | null;
  record: DailyAttendanceRecordDoc;
}): Promise<{
  available: boolean;
  teacherUid: string | null;
  teacherName: string;
  teacherAssignmentId: string | null;
  subjectId: string | null;
  subjectName: string;
  subjectCode: string;
  normalizedE164: string;
  waDigits: string;
  unavailableReason?: string;
}> {
  const { db, idToken, sectionScope, scheduledSession, record } = params;
  const subjectId = scheduledSession?.subjectId || record.sourceSubjectId || record.subjectId || null;
  const subjectName =
    scheduledSession?.subjectName || record.sourceSubjectName || record.subjectName || '';
  const subjectCode =
    scheduledSession?.subjectCode || record.sourceSubjectCode || record.subjectCode || '';
  let teacherUid = scheduledSession?.teacherUid || record.sourceTeacherUid || null;
  let teacherAssignmentId =
    scheduledSession?.teacherAssignmentId || record.sourceTeacherAssignmentId || null;
  let teacherName =
    scheduledSession?.teacherName || record.sourceTeacherName || record.teacherName || '';

  // 1. Resolve via explicit teacherAssignmentId if present
  if (teacherAssignmentId) {
    const asgn = await db
      .getDoc('subjectTeacherAssignments', teacherAssignmentId, idToken)
      .catch(() => null);
    if (!asgn || asgn.status !== 'active') {
      return {
        available: false,
        teacherUid: null,
        teacherName: teacherName || 'Unassigned Teacher',
        teacherAssignmentId,
        subjectId,
        subjectName,
        subjectCode,
        normalizedE164: '',
        waDigits: '',
        unavailableReason:
          'The scheduled teacher assignment is no longer active. WhatsApp sharing is disabled until an active teacher is assigned.',
      };
    }
    teacherUid = String(asgn.teacherUid || teacherUid || '');
    teacherName = String(asgn.teacherName || teacherName || '');
  }

  // 2. If teacherUid not yet resolved, look up active subjectTeacherAssignments for this exact subjectId + section
  let matchedSubjectDoc: Record<string, any> | null = null;
  if (subjectId) {
    matchedSubjectDoc =
      (await db.getDoc('subjects', subjectId, idToken).catch(() => null)) ||
      (await db.getDoc('publicSubjectOfferings', subjectId, idToken).catch(() => null));
  }

  if (!teacherUid && subjectId) {
    const assignments = await queryDocsWithFallback(
      db,
      'subjectTeacherAssignments',
      [
        { field: 'subjectId', value: subjectId },
        { field: 'status', value: 'active' },
      ],
      idToken,
      20
    );
    const sectionFiltered = assignments.filter((a) =>
      scopesMatchSection(
        {
          sectionId: a.data.sectionId,
          assignedClass: a.data.assignedClass,
          className: a.data.className,
          sectionName: a.data.sectionName,
        },
        sectionScope
      )
    );
    const chosen = sectionFiltered.length === 1 ? sectionFiltered[0] : assignments.length === 1 ? assignments[0] : null;
    if (sectionFiltered.length > 1) {
      return {
        available: false,
        teacherUid: null,
        teacherName: teacherName || 'Multiple Teachers',
        teacherAssignmentId: null,
        subjectId,
        subjectName,
        subjectCode,
        normalizedE164: '',
        waDigits: '',
        unavailableReason:
          'Multiple active teacher assignments exist for this scheduled subject. Resolve the assignment ambiguity before sharing via WhatsApp.',
      };
    }
    if (chosen) {
      teacherUid = String(chosen.data.teacherUid || '');
      teacherAssignmentId = chosen.id;
      teacherName = String(chosen.data.teacherName || teacherName || '');
    }
  }

  // 3. Fallback to matched subjects/{subjectId} or publicSubjectOfferings/{subjectId} doc ONLY when explicitly linked by subjectId
  if (!teacherUid && matchedSubjectDoc) {
    if (matchedSubjectDoc.teacherUid && matchedSubjectDoc.status !== 'revoked') {
      teacherUid = String(matchedSubjectDoc.teacherUid);
      teacherName = String(matchedSubjectDoc.assignedTeacher || teacherName || '');
      teacherAssignmentId = String(matchedSubjectDoc.assignmentId || teacherAssignmentId || '') || null;
    }
  }

  // 4. Last fallback: look up subjects (or publicSubjectOfferings) doc by exact subjectCode + section match (never fuzzy name guessing)
  if (!teacherUid && subjectCode) {
    let subjMatches = await queryDocsWithFallback(
      db,
      'subjects',
      [{ field: 'code', value: subjectCode }],
      idToken,
      20
    );
    if (subjMatches.length === 0) {
      subjMatches = await queryDocsWithFallback(
        db,
        'publicSubjectOfferings',
        [{ field: 'code', value: subjectCode }],
        idToken,
        20
      );
    }
    const exactSec = subjMatches.filter((s) =>
      scopesMatchSection(
        {
          sectionId: s.data.sectionId,
          assignedClass: s.data.assignedClass,
          className: s.data.className,
          sectionName: s.data.sectionName,
        },
        sectionScope
      )
    );
    if (exactSec.length === 1 && exactSec[0].data.teacherUid) {
      matchedSubjectDoc = exactSec[0].data;
      teacherUid = String(exactSec[0].data.teacherUid);
      teacherName = String(exactSec[0].data.assignedTeacher || teacherName || '');
      teacherAssignmentId = String(exactSec[0].data.assignmentId || '') || null;
    }
  }

  if (!teacherUid) {
    return {
      available: false,
      teacherUid: null,
      teacherName: teacherName || 'Unassigned Teacher',
      teacherAssignmentId,
      subjectId,
      subjectName,
      subjectCode,
      normalizedE164: '',
      waDigits: '',
      unavailableReason:
        'No active teacher account is linked to this scheduled class session yet. Attendance can still be marked and confirmed by your CR.',
    };
  }

  // 5. Verify teacher account status and extract authoritative WhatsApp phone number
  const [teacherUserDoc, teacherProfileDoc] = await Promise.all([
    db.getDoc('users', teacherUid, idToken).catch(() => null),
    db.getDoc('teacherProfiles', teacherUid, idToken).catch(() => null),
  ]);

  if (
    teacherUserDoc &&
    (teacherUserDoc.status === 'suspended' || teacherUserDoc.teacherStatus === 'revoked')
  ) {
    return {
      available: false,
      teacherUid,
      teacherName: String(teacherUserDoc.name || teacherName || 'Teacher'),
      teacherAssignmentId,
      subjectId,
      subjectName,
      subjectCode,
      normalizedE164: '',
      waDigits: '',
      unavailableReason:
        'The scheduled teacher account is currently inactive or revoked. WhatsApp sharing is disabled.',
    };
  }

  teacherName = String(
    teacherUserDoc?.name || teacherProfileDoc?.name || teacherName || 'Faculty Instructor'
  );

  // Authoritative WhatsApp phone lookup priority:
  // 1) teacherUserDoc.whatsappNumber / teacherUserDoc.phone
  // 2) teacherProfileDoc.whatsappNumber / teacherProfileDoc.phone
  // 3) matchedSubjectDoc.teacherWhatsappNumber / teacherWhatsApp (only if same teacherUid)
  // 4) claimed subjectInvitation for this teacherUid
  let rawPhone =
    teacherUserDoc?.whatsappNumber ||
    teacherUserDoc?.phone ||
    teacherProfileDoc?.whatsappNumber ||
    teacherProfileDoc?.phone ||
    '';

  if (!rawPhone && matchedSubjectDoc && matchedSubjectDoc.teacherUid === teacherUid) {
    rawPhone =
      matchedSubjectDoc.teacherWhatsappNumber || matchedSubjectDoc.teacherWhatsApp || '';
  }

  if (!rawPhone) {
    const claimedInvs = await queryDocsWithFallback(
      db,
      'subjectInvitations',
      [{ field: 'claimedByUid', value: teacherUid }],
      idToken,
      10
    );
    const withPhone = claimedInvs.find(
      (inv) => inv.data?.teacherWhatsappNumber || inv.data?.claimedByWhatsApp
    );
    if (withPhone) {
      rawPhone =
        withPhone.data.teacherWhatsappNumber || withPhone.data.claimedByWhatsApp || '';
    }
  }

  const normalized = normalizePakistaniWhatsAppNumber(rawPhone);
  if (!normalized.valid) {
    return {
      available: false,
      teacherUid,
      teacherName,
      teacherAssignmentId,
      subjectId,
      subjectName,
      subjectCode,
      normalizedE164: '',
      waDigits: '',
      unavailableReason:
        normalized.error ||
        `Teacher ${teacherName} does not have a valid WhatsApp phone number registered yet. Attendance can still be saved and submitted to your CR.`,
    };
  }

  return {
    available: true,
    teacherUid,
    teacherName,
    teacherAssignmentId,
    subjectId,
    subjectName,
    subjectCode,
    normalizedE164: normalized.normalizedE164,
    waDigits: normalized.waDigits,
  };
}

function isFirestoreQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code = String((err as any)?.code ?? '');
  return /\(429\)|RESOURCE_EXHAUSTED|Quota exceeded|Too Many Requests|\bcode\b["']?\s*[:=]\s*8\b/i.test(
    `${code} ${msg}`
  );
}

function isFirestoreUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code = String((err as any)?.code ?? '');
  return /\(503\)|\(504\)|UNAVAILABLE|DEADLINE_EXCEEDED|AbortError|timed out/i.test(
    `${code} ${msg}`
  );
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof ApiError) {
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.extra || {}),
    });
    return;
  }
  if (isFirestoreQuotaError(err)) {
    res.setHeader('Retry-After', '30');
    console.warn('[SmartAttendanceAPI Quota] status=429 code=FIRESTORE_QUOTA_EXHAUSTED');
    res.status(429).json({
      error: 'Database read quota is temporarily exhausted. Please try again shortly.',
      code: 'FIRESTORE_QUOTA_EXHAUSTED',
      retryable: true,
      retryAfterSeconds: 30,
    });
    return;
  }
  if (isFirestoreUnavailableError(err)) {
    res.setHeader('Retry-After', '15');
    console.warn('[SmartAttendanceAPI Unavailable] status=503 code=FIRESTORE_UNAVAILABLE');
    res.status(503).json({
      error: 'Database service is temporarily unavailable. Please try again shortly.',
      code: 'FIRESTORE_UNAVAILABLE',
      retryable: true,
      retryAfterSeconds: 15,
    });
    return;
  }
  sendSanitizedApiError({
    res,
    err,
    scope: 'smartAttendance',
    fallbackStatus: 500,
    fallbackCode: 'ATTENDANCE_SERVER_ERROR',
    fallbackMessage: 'Unexpected server error in attendance operation.',
  });
}

const ATTENDANCE_ACTIVE_TASK_CACHE_TTL_MS = 30_000;
const ATTENDANCE_ACTIVE_TASK_QUOTA_COOLDOWN_MS = 30_000;

export function createSmartAttendanceRouter(options: SmartAttendanceHandlerOptions): Router {
  const router = express.Router();
  const { authenticate, db } = options;
  const getNowMs = () => (options.now ? options.now() : Date.now());
  const assistantActiveTasksCache = new Map<
    string,
    { fetchedAtMs: number; tasks: AttendanceAssistantTaskDoc[] }
  >();
  const assistantActiveTasksInFlight = new Map<string, Promise<AttendanceAssistantTaskDoc[]>>();
  let assistantTasksQuotaCooldownUntilMs = 0;

  // Invalidate short-lived active-task read cache around any mutating attendance request
  router.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      assistantActiveTasksCache.clear();
      res.on('finish', () => {
        assistantActiveTasksCache.clear();
      });
    }
    next();
  });

  async function requireAuth(req: Request): Promise<{
    caller: SmartAttendanceVerifiedCaller;
    profile: Record<string, any> | null;
    isAdmin: boolean;
  }> {
    const caller = await authenticate(req);
    if (!caller) {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Authentication required for attendance operations.');
    }
    const [profile, isAdmin] = await Promise.all([
      loadUserProfile(db, caller.uid, caller.email, caller.idToken),
      isCallerMasterAdmin(db, caller),
    ]);
    if (profile?.status === 'suspended') {
      throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'Suspended accounts cannot access attendance operations.');
    }
    return { caller, profile, isAdmin };
  }

  /**
   * Resolves whether the caller can manage delegation for a section (active CR, active scheduled Teacher emergency, or Master Admin emergency).
   */
  async function resolveDelegationAuthority(params: {
    caller: SmartAttendanceVerifiedCaller;
    profile: Record<string, any> | null;
    isAdmin: boolean;
    requestedClass?: string;
    requestedSectionId?: string;
    requestedGenderScope?: AttendanceGenderScope | 'all';
    isEmergencyDelegation?: boolean;
  }): Promise<{
    actorRole: 'cr' | 'gr' | 'teacher' | 'master_admin';
    actorName: string;
    actorEmail: string;
    genderScope: AttendanceGenderScope | 'all';
    isEmergency: boolean;
    sectionScope: {
      assignedClass: string;
      classId: string;
      className: string;
      sectionId: string;
      sectionName: string;
      academicSession: string | null;
    };
  }> {
    const {
      caller,
      profile,
      isAdmin,
      requestedClass,
      requestedSectionId,
      requestedGenderScope,
      isEmergencyDelegation,
    } = params;

    // 1. Check active CR or GR scope first
    const repScope = await resolveActiveRepresentativeScope(db, caller, profile);
    if (repScope && !isEmergencyDelegation) {
      if (
        (requestedSectionId && repScope.sectionId && requestedSectionId !== repScope.sectionId) ||
        (requestedClass &&
          repScope.assignedClass &&
          normalizeAcademicKey(requestedClass) !== normalizeAcademicKey(repScope.assignedClass))
      ) {
        const roleTag = repScope.role === 'gr' ? 'GR' : 'CR';
        throw new ApiError(
          403,
          'CROSS_SECTION_FORBIDDEN',
          `You are only authorized as ${roleTag} for ${repScope.assignedClass} and cannot manage attendance for another section.`
        );
      }
      return {
        actorRole: repScope.role,
        actorName: String(
          profile?.name ||
            caller.email ||
            (repScope.role === 'gr' ? 'Girl Representative' : 'Class Representative')
        ),
        actorEmail: caller.email,
        genderScope: repScope.genderScope,
        isEmergency: false,
        sectionScope: repScope,
      };
    }

    // 2. Emergency delegation by Master Admin
    if (isAdmin && isEmergencyDelegation) {
      const assignedClass = String(requestedClass || '').trim();
      if (!assignedClass) {
        throw new ApiError(400, 'SECTION_REQUIRED', 'Target class/section is required for emergency delegation.');
      }
      return {
        actorRole: 'master_admin',
        actorName: String(profile?.name || 'Master Admin'),
        actorEmail: caller.email,
        genderScope: requestedGenderScope || 'all',
        isEmergency: true,
        sectionScope: {
          assignedClass,
          classId: '',
          className: assignedClass,
          sectionId: String(requestedSectionId || ''),
          sectionName: '',
          academicSession: null,
        },
      };
    }

    // 3. Emergency delegation by an active Teacher assigned to the target section
    if (
      isEmergencyDelegation &&
      profile?.role === 'teacher' &&
      profile?.teacherStatus === 'active'
    ) {
      const assignedClass = String(requestedClass || '').trim();
      if (!assignedClass && !requestedSectionId) {
        throw new ApiError(400, 'SECTION_REQUIRED', 'Target section is required for teacher emergency delegation.');
      }
      const teacherAssignments = await queryDocsWithFallback(
        db,
        'subjectTeacherAssignments',
        [
          { field: 'teacherUid', value: caller.uid },
          { field: 'status', value: 'active' },
        ],
        caller.idToken,
        50
      );
      const matchingAssignment = teacherAssignments.find((a) =>
        scopesMatchSection(
          {
            sectionId: a.data.sectionId,
            assignedClass: a.data.assignedClass,
            className: a.data.className,
            sectionName: a.data.sectionName,
          },
          {
            sectionId: requestedSectionId,
            assignedClass,
          }
        )
      );
      if (!matchingAssignment) {
        throw new ApiError(
          403,
          'TEACHER_SECTION_FORBIDDEN',
          'Emergency delegation is only allowed for sections where you hold an active teaching assignment.'
        );
      }
      const d = matchingAssignment.data;
      const resolvedClass =
        String(d.assignedClass || assignedClass || '').trim() ||
        formatSectionDisplayLabel(String(d.className || ''), String(d.sectionName || ''));
      return {
        actorRole: 'teacher',
        actorName: String(profile.name || caller.email || 'Teacher'),
        actorEmail: caller.email,
        genderScope: requestedGenderScope || 'all',
        isEmergency: true,
        sectionScope: {
          assignedClass: resolvedClass,
          classId: String(d.classId || ''),
          className: String(d.className || resolvedClass),
          sectionId: String(d.sectionId || requestedSectionId || ''),
          sectionName: String(d.sectionName || ''),
          academicSession: d.academicSession || null,
        },
      };
    }

    throw new ApiError(
      403,
      'CR_AUTHORIZATION_REQUIRED',
      'Only an active Class Representative or Girl Representative for this section (or authorized emergency Teacher/Admin) can assign attendance assistants.'
    );
  }

  // ---------------------------------------------------------------------------
  // 1. GET /api/attendance/live-context (getLiveAttendanceContext)
  // ---------------------------------------------------------------------------
  router.get('/live-context', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const targetDate = String(req.query.date || '').trim() || getKarachiDateString(nowMs);
      const requestedTaskId = String(req.query.taskId || '').trim();
      const requestedClass = String(req.query.classId || '').trim();

      let assignedClass = requestedClass;
      let sectionId = String(req.query.sectionId || '').trim();
      let activeTask: AttendanceAssistantTaskDoc | null = null;
      let actorRole: AttendanceActorRole = 'cr';
      let genderScope: AttendanceGenderScope | 'all' = 'all';

      const crScope = await resolveActiveCRScope(db, caller, profile);

      if (requestedTaskId) {
        const taskRaw = await db
          .getDoc('attendanceAssistantTasks', requestedTaskId, caller.idToken)
          .catch(() => null);
        if (!taskRaw) {
          throw new ApiError(404, 'TASK_NOT_FOUND', 'Attendance assistant task not found.');
        }
        const task = await expireTaskIfNeeded(
          db,
          { ...(taskRaw as AttendanceAssistantTaskDoc), id: requestedTaskId },
          nowMs,
          caller.idToken
        );
        const isTaskOwner = task.assistantUid === caller.uid;
        const isSectionCR =
          crScope &&
          scopesMatchSection(crScope, {
            sectionId: task.sectionId,
            assignedClass: task.assignedClass || task.classId,
          });
        if (!isTaskOwner && !isSectionCR && !isAdmin) {
          throw new ApiError(403, 'FORBIDDEN', 'You are not authorized to inspect this attendance task.');
        }
        activeTask = task;
        assignedClass = task.assignedClass || task.classId;
        sectionId = task.sectionId || sectionId;
        actorRole = isTaskOwner && !isSectionCR ? 'assistant' : isAdmin ? 'master_admin' : crScope?.role || 'cr';
        genderScope = task.genderScope || crScope?.genderScope || 'male';
      } else if (crScope) {
        assignedClass = crScope.assignedClass;
        sectionId = crScope.sectionId;
        actorRole = crScope.role;
        genderScope = crScope.genderScope;
      } else if (!isAdmin) {
        // Check if caller has an active assistant task for targetDate
        const tasks = await queryDocsWithFallback(
          db,
          'attendanceAssistantTasks',
          [{ field: 'assistantUid', value: caller.uid }],
          caller.idToken,
          30
        );
        for (const t of tasks) {
          const hydrated = await expireTaskIfNeeded(
            db,
            { ...(t.data as AttendanceAssistantTaskDoc), id: t.id },
            nowMs,
            caller.idToken
          );
          if (
            hydrated.attendanceDate === targetDate &&
            isAttendanceAssistantTaskEffectivelyActive(hydrated, nowMs)
          ) {
            activeTask = hydrated;
            assignedClass = hydrated.assignedClass || hydrated.classId;
            sectionId = hydrated.sectionId;
            actorRole = 'assistant';
            genderScope = hydrated.genderScope || 'male';
            break;
          }
        }
      } else {
        actorRole = 'master_admin';
        genderScope = 'all';
      }

      if (!assignedClass) {
        throw new ApiError(400, 'SECTION_REQUIRED', 'No active section or attendance task found for your account.');
      }

      const recordId = getDeterministicDailyAttendanceId(assignedClass, targetDate);
      const [cutoffHHmm, scheduleBundle, existingRaw] = await Promise.all([
        loadAttendanceCutoffConfig(db, caller.idToken),
        loadPublishedScheduleAndOverrides(db, assignedClass, caller.idToken),
        db.getDoc('attendanceSessions', recordId, caller.idToken).catch(() => null),
      ]);

      const existingRecord = existingRaw ? hydrateDailyRecordFromRaw(existingRaw, recordId) : null;

      // Also check active task attached to this actor's gender track if not yet loaded
      const trackTaskId =
        genderScope === 'female'
          ? existingRecord?.femaleTrack?.currentAssistantTaskId
          : genderScope === 'male'
          ? existingRecord?.maleTrack?.currentAssistantTaskId || existingRecord?.currentAssistantTaskId
          : existingRecord?.currentAssistantTaskId;

      if (!activeTask && trackTaskId) {
        const recTaskRaw = await db
          .getDoc('attendanceAssistantTasks', trackTaskId, caller.idToken)
          .catch(() => null);
        if (recTaskRaw) {
          activeTask = await expireTaskIfNeeded(
            db,
            {
              ...(recTaskRaw as AttendanceAssistantTaskDoc),
              id: trackTaskId,
            },
            nowMs,
            caller.idToken
          );
        }
      }

      // Evaluate timetable against this actor's track completion (so GR can mark Girls even if CR confirmed Boys)
      const evalDailyRecord =
        existingRecord && (genderScope === 'male' || genderScope === 'female')
          ? {
              ...existingRecord,
              finalized: isTrackFinalized(existingRecord, genderScope),
              workflowStatus:
                getTrackState(existingRecord, genderScope)?.workflowStatus || existingRecord.workflowStatus,
            }
          : existingRecord;

      const timetable = evaluateLiveTimetableAttendanceState({
        schedule: scheduleBundle.schedule,
        overrides: scheduleBundle.overrides,
        existingDailyRecord: evalDailyRecord,
        nowMs,
        targetDate,
        cutoffHHmm,
      });

      res.json({
        serverTimeMs: nowMs,
        serverTimeIso: new Date(nowMs).toISOString(),
        actorRole,
        genderScope,
        assignedClass,
        sectionId,
        attendanceRecordId: recordId,
        timetable,
        dailyRecord: existingRecord,
        activeTask:
          activeTask && isAttendanceAssistantTaskEffectivelyActive(activeTask, nowMs)
            ? activeTask
            : null,
        latestTask: activeTask,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. GET /api/attendance/eligible-assistants (getEligibleAttendanceAssistants)
  // ---------------------------------------------------------------------------
  router.get('/eligible-assistants', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const isEmergency = req.query.emergency === 'true';
      const requestedClass = String(req.query.classId || '').trim();
      const requestedSectionId = String(req.query.sectionId || '').trim();
      const attendanceDate = String(req.query.date || '').trim() || getKarachiDateString(nowMs);
      const searchQ = String(req.query.q || '').trim().toLowerCase();
      const rawGenderQuery = String(req.query.genderScope || '').trim().toLowerCase();
      const requestedGenderScope: AttendanceGenderScope | 'all' | undefined =
        rawGenderQuery === 'male' || rawGenderQuery === 'female' ? rawGenderQuery : undefined;

      const authz = await resolveDelegationAuthority({
        caller,
        profile,
        isAdmin,
        requestedClass,
        requestedSectionId,
        requestedGenderScope,
        isEmergencyDelegation: isEmergency,
      });

      const roster = await resolveSectionRoster(db, authz.sectionScope, caller.idToken);
      const recordId = getDeterministicDailyAttendanceId(
        authz.sectionScope.assignedClass,
        attendanceDate
      );
      const existingRaw = await db
        .getDoc('attendanceSessions', recordId, caller.idToken)
        .catch(() => null);
      const hydratedExisting = existingRaw ? hydrateDailyRecordFromRaw(existingRaw, recordId) : null;

      const trackTaskId =
        authz.genderScope === 'female'
          ? hydratedExisting?.femaleTrack?.currentAssistantTaskId
          : authz.genderScope === 'male'
          ? hydratedExisting?.maleTrack?.currentAssistantTaskId || hydratedExisting?.currentAssistantTaskId
          : hydratedExisting?.currentAssistantTaskId;

      let currentAssistantUid: string | null = null;
      if (trackTaskId) {
        const taskRaw = await db
          .getDoc('attendanceAssistantTasks', trackTaskId, caller.idToken)
          .catch(() => null);
        if (taskRaw) {
          const checked = await expireTaskIfNeeded(
            db,
            { ...(taskRaw as AttendanceAssistantTaskDoc), id: trackTaskId },
            nowMs,
            caller.idToken
          );
          if (isAttendanceAssistantTaskEffectivelyActive(checked, nowMs)) {
            currentAssistantUid = checked.assistantUid;
          }
        }
      }

      const candidates: EligibleAttendanceAssistantCandidate[] = roster
        .filter((m) => {
          // Do not list the assigning CR/GR themselves as their own temporary assistant
          if (m.studentUid === caller.uid) return false;
          // Strict gender scoping: CR picks Male assistants only, GR picks Female assistants only
          if (authz.genderScope !== 'all' && normalizeAttendanceEntryGender(m.gender) !== authz.genderScope) {
            return false;
          }
          if (!searchQ) return true;
          return (
            m.studentName.toLowerCase().includes(searchQ) ||
            m.rollNumber.toLowerCase().includes(searchQ) ||
            (m.studentEmail || '').toLowerCase().includes(searchQ)
          );
        })
        .map((m) => ({
          studentUid: m.studentUid,
          enrollmentId: m.enrollmentId,
          studentName: m.studentName,
          rollNumber: m.rollNumber,
          studentEmail: m.studentEmail || '',
          gender: normalizeAttendanceEntryGender(m.gender),
          classId: m.classId,
          className: m.className,
          sectionId: m.sectionId,
          sectionName: m.sectionName,
          assignedClass: m.assignedClass,
          isCR: m.isCR,
          isGR: m.isGR,
          isCurrentAssistant: currentAssistantUid === m.studentUid,
        }));

      res.json({
        assignedClass: authz.sectionScope.assignedClass,
        sectionId: authz.sectionScope.sectionId,
        attendanceDate,
        genderScope: authz.genderScope,
        candidates,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. POST /api/attendance/assistants/assign & /assistants/replace
  // ---------------------------------------------------------------------------
  async function handleAssignOrReplaceAssistant(
    req: Request,
    res: Response,
    forceReplace: boolean
  ): Promise<void> {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const body = req.body || {};

      const assistantUid = String(body.assistantUid || '').trim();
      const physicalPresenceConfirmed = body.physicalPresenceConfirmed === true;
      const confirmationMethod = String(
        body.presenceConfirmationMethod || 'in_person'
      ).trim() as PhysicalPresenceConfirmationMethod;
      const replaceExisting = forceReplace || body.replaceExisting === true;
      const isEmergencyDelegation = body.isEmergencyDelegation === true;
      const emergencyReason = body.emergencyReason ? String(body.emergencyReason).trim() : null;
      const attendanceDate = String(body.attendanceDate || '').trim() || getKarachiDateString(nowMs);
      const requestedClass = String(body.classId || '').trim();
      const requestedSectionId = String(body.sectionId || '').trim();

      if (!assistantUid) {
        throw new ApiError(400, 'ASSISTANT_UID_REQUIRED', 'Please select an eligible student to assign.');
      }
      if (!physicalPresenceConfirmed) {
        throw new ApiError(
          400,
          'PHYSICAL_PRESENCE_REQUIRED',
          'Physical presence confirmation is mandatory before assigning an attendance assistant.'
        );
      }
      if (!VALID_PRESENCE_METHODS.has(confirmationMethod)) {
        throw new ApiError(
          400,
          'INVALID_CONFIRMATION_METHOD',
          'Invalid physical presence confirmation method.'
        );
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate)) {
        throw new ApiError(400, 'INVALID_DATE', 'Attendance date must be in YYYY-MM-DD format.');
      }

      const rawGenderBody = String(body.genderScope || '').trim().toLowerCase();
      const requestedGenderScope: AttendanceGenderScope | 'all' | undefined =
        rawGenderBody === 'male' || rawGenderBody === 'female' ? rawGenderBody : undefined;

      const authz = await resolveDelegationAuthority({
        caller,
        profile,
        isAdmin,
        requestedClass,
        requestedSectionId,
        requestedGenderScope,
        isEmergencyDelegation,
      });

      if (assistantUid === caller.uid) {
        throw new ApiError(
          400,
          'CANNOT_SELF_ASSIGN',
          'You already hold direct attendance authority and cannot assign yourself as a temporary assistant.'
        );
      }

      // Load eligible roster strictly scoped to section
      const roster = await resolveSectionRoster(db, authz.sectionScope, caller.idToken);
      const selectedStudent = roster.find((m) => m.studentUid === assistantUid);
      if (!selectedStudent) {
        throw new ApiError(
          403,
          'STUDENT_NOT_IN_SECTION',
          'The selected student is not an active enrolled student of this section.'
        );
      }

      const selectedStudentGender = normalizeAttendanceEntryGender(selectedStudent.gender);
      const taskGenderScope: AttendanceGenderScope =
        authz.genderScope === 'male' || authz.genderScope === 'female'
          ? authz.genderScope
          : selectedStudentGender;

      if (authz.genderScope !== 'all' && selectedStudentGender !== authz.genderScope) {
        const expectedLabel = authz.genderScope === 'female' ? 'Female' : 'Male';
        const roleLabel = authz.actorRole === 'gr' ? 'Girl Representative (GR)' : 'Class Representative (CR)';
        throw new ApiError(
          403,
          'ASSISTANT_GENDER_MISMATCH',
          `${roleLabel} can only delegate attendance to ${expectedLabel} students in this section.`
        );
      }

      const taskRepRole: 'cr' | 'gr' = taskGenderScope === 'female' ? 'gr' : 'cr';
      const trackKey = getTrackKeyForGender(taskGenderScope);

      const [cutoffHHmm, scheduleBundle] = await Promise.all([
        loadAttendanceCutoffConfig(db, caller.idToken),
        loadPublishedScheduleAndOverrides(db, authz.sectionScope.assignedClass, caller.idToken),
      ]);

      const cutoffAtMs = computeKarachiDayCutoffMs(attendanceDate, cutoffHHmm);
      if (nowMs >= cutoffAtMs) {
        throw new ApiError(
          400,
          'CUTOFF_PASSED',
          `Cannot assign an attendance assistant after the attendance-day cutoff (${cutoffHHmm} PKT).`
        );
      }

      const recordId = getDeterministicDailyAttendanceId(
        authz.sectionScope.assignedClass,
        attendanceDate
      );
      const karachi = getKarachiDateTime(new Date(nowMs));
      const newTaskId = generateId('attask');

      const txResult = await db.runTransaction(
        caller.idToken,
        async (tx: TeacherInvitationTxContext) => {
          const existingRaw = await tx.getDoc('attendanceSessions', recordId);
          let record: DailyAttendanceRecordDoc;

          if (existingRaw) {
            record = hydrateDailyRecordFromRaw(existingRaw, recordId);
            if (isTrackFinalized(record, taskGenderScope)) {
              const trackLabel = taskGenderScope === 'female' ? 'Girls (GR)' : 'Boys (CR)';
              throw new ApiError(
                409,
                'ATTENDANCE_ALREADY_CONFIRMED',
                `Official ${trackLabel} daily attendance for this section and date is already confirmed. A temporary assistant cannot be assigned.`
              );
            }
          } else {
            const evalState = evaluateLiveTimetableAttendanceState({
              schedule: scheduleBundle.schedule,
              overrides: scheduleBundle.overrides,
              existingDailyRecord: null,
              nowMs,
              targetDate: attendanceDate,
              cutoffHHmm,
            });
            const sourceSession =
              evalState.liveSession ||
              evalState.previousPendingSession ||
              evalState.nextSession ||
              evalState.allDaySessions.find((s) => s.status !== 'cancelled') ||
              null;

            record = buildInitialDailyAttendanceRecord({
              recordId,
              assignedClass: authz.sectionScope.assignedClass,
              academicClassId: authz.sectionScope.classId,
              className: authz.sectionScope.className,
              sectionId: authz.sectionScope.sectionId,
              sectionName: authz.sectionScope.sectionName,
              academicSession: authz.sectionScope.academicSession,
              attendanceDate,
              dayOfWeek: WEEKDAY_FULL_NAMES[karachi.weekday] || karachi.weekday,
              cutoffHHmm,
              cutoffAtMs,
              roster: roster.map((r) => ({
                studentUid: r.studentUid,
                enrollmentId: r.enrollmentId,
                studentName: r.studentName,
                rollNumber: r.rollNumber,
                studentEmail: r.studentEmail,
                gender: normalizeAttendanceEntryGender(r.gender),
              })),
              sourceSession,
              actorUid: caller.uid,
              actorName: authz.actorName,
              actorEmail: authz.actorEmail,
              nowIso,
            });
          }

          // Enforce single active assistant PER GENDER TRACK atomically (CR male assistant and GR female assistant can coexist!)
          const existingTrack = getTrackState(record, taskGenderScope);
          const existingTrackTaskId =
            existingTrack?.currentAssistantTaskId ||
            (taskGenderScope === 'male' ? record.currentAssistantTaskId : null);

          let replacedTaskId: string | null = null;
          let replacedAssistantName: string | null = null;
          if (existingTrackTaskId) {
            const existingTaskRaw = await tx.getDoc(
              'attendanceAssistantTasks',
              existingTrackTaskId
            );
            if (existingTaskRaw) {
              const existingTask = {
                ...(existingTaskRaw as AttendanceAssistantTaskDoc),
                id: existingTrackTaskId,
              };
              const stillActive = isAttendanceAssistantTaskEffectivelyActive(existingTask, nowMs);
              if (stillActive) {
                if (!replaceExisting) {
                  throw new ApiError(
                    409,
                    'ACTIVE_ASSISTANT_EXISTS',
                    `${existingTask.assistantName} (${existingTask.assistantRollNumber}) is already the active ${taskGenderScope === 'female' ? 'Girls' : 'Boys'} attendance assistant for ${attendanceDate}. Revoke or replace them to assign another student.`,
                    { currentTask: existingTask }
                  );
                }
                replacedTaskId = existingTask.id;
                replacedAssistantName = existingTask.assistantName;
                await txPatchDocSafe(tx, 'attendanceAssistantTasks', existingTask.id, {
                  status: 'revoked',
                  revokedAt: nowIso,
                  revokedByUid: caller.uid,
                  revocationReason: `Replaced with ${selectedStudent.studentName} (${selectedStudent.rollNumber}).`,
                  replacedByTaskId: newTaskId,
                  updatedAt: nowIso,
                });
              } else if (
                existingTask.status === 'active' ||
                existingTask.status === 'in_progress'
              ) {
                await txPatchDocSafe(tx, 'attendanceAssistantTasks', existingTask.id, {
                  status: 'expired',
                  updatedAt: nowIso,
                });
              }
            }
          }

          // Resolve active/scheduled session metadata for task linkage
          const evalNow = evaluateLiveTimetableAttendanceState({
            schedule: scheduleBundle.schedule,
            overrides: scheduleBundle.overrides,
            existingDailyRecord: record,
            nowMs,
            targetDate: attendanceDate,
            cutoffHHmm,
          });
          const linkedSession =
            evalNow.liveSession ||
            evalNow.previousPendingSession ||
            evalNow.nextSession ||
            null;

          const newTask: AttendanceAssistantTaskDoc = {
            id: newTaskId,
            institutionId: ATTENDANCE_INSTITUTION_ID,
            classId: authz.sectionScope.assignedClass,
            academicClassId: authz.sectionScope.classId,
            className: authz.sectionScope.className,
            sectionId: authz.sectionScope.sectionId,
            sectionName: authz.sectionScope.sectionName,
            assignedClass: authz.sectionScope.assignedClass,
            attendanceRecordId: recordId,
            attendanceDate,
            genderScope: taskGenderScope,
            representativeRole: taskRepRole,
            scheduledSessionId:
              record.sourceScheduledSessionId || linkedSession?.scheduledSessionId || null,
            teacherUid: record.sourceTeacherUid || linkedSession?.teacherUid || null,
            assistantUid: selectedStudent.studentUid,
            assistantName: selectedStudent.studentName,
            assistantRollNumber: selectedStudent.rollNumber,
            assistantEmail: selectedStudent.studentEmail || '',
            assistantIsCR: selectedStudent.isCR,
            assistantIsGR: selectedStudent.isGR,
            crUid: authz.actorRole === 'cr' || authz.actorRole === 'gr' ? caller.uid : record.recordedByUid || caller.uid,
            crName: authz.actorRole === 'cr' || authz.actorRole === 'gr' ? authz.actorName : record.recordedByName || authz.actorName,
            crEmail: authz.actorRole === 'cr' || authz.actorRole === 'gr' ? authz.actorEmail : record.recordedByEmail || authz.actorEmail,
            assignedByUid: caller.uid,
            assignedByName: authz.actorName,
            assignedByRole: authz.actorRole,
            isEmergencyDelegation: authz.isEmergency,
            emergencyReason: authz.isEmergency ? emergencyReason || `${taskRepRole.toUpperCase()} unavailable` : null,
            physicalPresenceConfirmed: true,
            presenceConfirmedByUid: caller.uid,
            presenceConfirmedAt: nowIso,
            presenceConfirmationMethod: confirmationMethod,
            status: 'active',
            assignedAt: nowIso,
            startedAt: null,
            expiresAt: new Date(cutoffAtMs).toISOString(),
            expiresAtMs: cutoffAtMs,
            submittedAt: null,
            completedAt: null,
            revokedAt: null,
            revokedByUid: null,
            revocationReason: null,
            replacedByTaskId: null,
            updatedAt: nowIso,
          };

          const updatedTrack = buildTrackStateFromEntries(record.entries, taskGenderScope, {
            ...(existingTrack || {}),
            currentAssistantTaskId: newTaskId,
            currentAssistantUid: newTask.assistantUid,
            currentAssistantName: newTask.assistantName,
            currentAssistantRollNumber: newTask.assistantRollNumber,
            currentAssistantStatus: 'active',
            currentAssistantExpiresAt: newTask.expiresAt,
            currentAssistantExpiresAtMs: cutoffAtMs,
            workflowStatus:
              existingTrack?.workflowStatus === 'awaiting_cr_review'
                ? 'in_progress'
                : existingTrack?.workflowStatus || 'draft',
          });

          // Preserve EVERY previously saved attendance entry; DO NOT auto-mark assistant Present
          const updatedRecord: DailyAttendanceRecordDoc = {
            ...record,
            [trackKey]: updatedTrack,
            // Keep top-level pointer synchronized for single-track / backward-compat reads
            ...(taskGenderScope === 'male' || !record.currentAssistantTaskId
              ? {
                  currentAssistantTaskId: newTaskId,
                  currentAssistantUid: newTask.assistantUid,
                  currentAssistantName: newTask.assistantName,
                  currentAssistantRollNumber: newTask.assistantRollNumber,
                  currentAssistantStatus: 'active' as const,
                  currentAssistantExpiresAt: newTask.expiresAt,
                  currentAssistantExpiresAtMs: cutoffAtMs,
                }
              : {}),
            workflowStatus:
              record.workflowStatus === 'awaiting_cr_review'
                ? 'in_progress'
                : record.workflowStatus,
            revision: record.revision + 1,
            updatedAt: nowIso,
          };

          await tx.setDoc('attendanceAssistantTasks', newTaskId, newTask);
          await tx.setDoc('attendanceSessions', recordId, updatedRecord);

          const auditId = generateId('ataud');
          const auditEvent: AttendanceAuditEventDoc = {
            id: auditId,
            attendanceRecordId: recordId,
            attendanceDate,
            classId: authz.sectionScope.assignedClass,
            sectionId: authz.sectionScope.sectionId,
            actorUid: caller.uid,
            actorName: authz.actorName,
            actorRole: authz.actorRole,
            operation: replacedTaskId ? 'assistant_replaced' : 'assistant_assigned',
            taskId: newTaskId,
            affectedStudentUid: selectedStudent.studentUid,
            previousValue: replacedTaskId
              ? { taskId: replacedTaskId, assistantName: replacedAssistantName }
              : null,
            newValue: {
              taskId: newTaskId,
              assistantUid: selectedStudent.studentUid,
              assistantName: selectedStudent.studentName,
              assistantRollNumber: selectedStudent.rollNumber,
              genderScope: taskGenderScope,
              presenceConfirmationMethod: confirmationMethod,
              isEmergencyDelegation: authz.isEmergency,
            },
            details: replacedTaskId
              ? `${authz.actorName} replaced ${taskGenderScope} assistant ${replacedAssistantName} with ${selectedStudent.studentName} (${selectedStudent.rollNumber}) for ${authz.sectionScope.assignedClass} on ${attendanceDate} (presence confirmed via ${confirmationMethod}).`
              : `${authz.actorName} assigned ${selectedStudent.studentName} (${selectedStudent.rollNumber}) as temporary ${taskGenderScope} attendance assistant for ${authz.sectionScope.assignedClass} on ${attendanceDate} (presence confirmed via ${confirmationMethod}).`,
            createdAt: nowIso,
          };
          await tx.setDoc('attendanceAudit', auditId, auditEvent);

          return { task: newTask, record: updatedRecord, replacedTaskId };
        }
      );

      const assistantNotif = formatAttendanceAssistantMinimalPayload({
        assignedClass: authz.sectionScope.assignedClass,
        actorName: authz.actorName,
        genderScope: taskGenderScope,
        attendanceDate,
      });
      void fanOutNotificationsAndPush({
        db,
        idToken: caller.idToken,
        docIdPrefix: `att_asst_${newTaskId}`,
        recipients: [
          {
            uid: selectedStudent.studentUid,
            email: selectedStudent.studentEmail || '',
            role: selectedStudent.isGR ? 'gr' : selectedStudent.isCR ? 'cr' : 'student',
          },
        ],
        category: 'attendance',
        eventType: 'attendance_assistant_assigned',
        title: assistantNotif.title,
        body: assistantNotif.body,
        url: assistantNotif.url,
        eventId: newTaskId,
        nowMs,
        actionTab: 'home',
        classId: authz.sectionScope.classId || null,
        sectionId: authz.sectionScope.sectionId || null,
        assignedClass: authz.sectionScope.assignedClass || null,
        excludeUid: caller.uid,
        extraFields: {
          attendanceDate,
          taskId: newTaskId,
          genderScope: taskGenderScope,
        },
      }).catch(() => {});

      res.status(201).json({
        success: true,
        task: txResult.task,
        dailyRecord: txResult.record,
        replacedTaskId: txResult.replacedTaskId,
      });
    } catch (err) {
      handleError(res, err);
    }
  }

  router.post('/assistants/assign', (req, res) => handleAssignOrReplaceAssistant(req, res, false));
  router.post('/assistants/replace', (req, res) => handleAssignOrReplaceAssistant(req, res, true));

  // ---------------------------------------------------------------------------
  // 4. POST /api/attendance/assistants/:taskId/revoke (revokeAttendanceAssistant)
  // ---------------------------------------------------------------------------
  router.post('/assistants/:taskId/revoke', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const taskId = String(req.params.taskId || '').trim();
      const reason = String(req.body?.reason || 'Revoked by Class Representative.').trim();

      if (!taskId) {
        throw new ApiError(400, 'TASK_ID_REQUIRED', 'Assistant task ID is required.');
      }

      const taskRaw = await db
        .getDoc('attendanceAssistantTasks', taskId, caller.idToken)
        .catch(() => null);
      if (!taskRaw) {
        throw new ApiError(404, 'TASK_NOT_FOUND', 'Attendance assistant task not found.');
      }

      const existingTask = { ...(taskRaw as AttendanceAssistantTaskDoc), id: taskId };
      const taskGenderScope: AttendanceGenderScope =
        existingTask.genderScope === 'female' ? 'female' : 'male';
      const crScope = await resolveActiveCRScope(db, caller, profile);
      const isSectionRep =
        crScope &&
        scopesMatchSection(crScope, {
          sectionId: existingTask.sectionId,
          assignedClass: existingTask.assignedClass || existingTask.classId,
        }) &&
        crScope.genderScope === taskGenderScope;
      const isEmergencyAssigner =
        existingTask.assignedByUid === caller.uid && existingTask.isEmergencyDelegation;

      if (!isSectionRep && !isAdmin && !isEmergencyAssigner) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          `Only an active ${taskGenderScope === 'female' ? 'Girl Representative (GR)' : 'Class Representative (CR)'} for this section (or Master Admin) can revoke this attendance assistant.`
        );
      }

      if (existingTask.status === 'revoked') {
        res.json({ success: true, alreadyRevoked: true, task: existingTask });
        return;
      }

      const actorRole: AttendanceActorRole = isSectionRep
        ? crScope!.role
        : isAdmin
        ? 'master_admin'
        : 'teacher';
      const actorName = String(profile?.name || caller.email || 'Authorized Manager');

      const result = await db.runTransaction(
        caller.idToken,
        async (tx: TeacherInvitationTxContext) => {
          // Read daily attendance record BEFORE any transactional writes (required by Firestore Admin SDK)
          const recRaw = await tx.getDoc('attendanceSessions', existingTask.attendanceRecordId);

          const updatedTask: AttendanceAssistantTaskDoc = {
            ...existingTask,
            status: 'revoked',
            revokedAt: nowIso,
            revokedByUid: caller.uid,
            revocationReason: reason,
            updatedAt: nowIso,
          };
          await tx.setDoc('attendanceAssistantTasks', taskId, updatedTask);

          // Clear active assistant pointer on daily record track while preserving ALL saved entries
          if (recRaw) {
            const trackKey = getTrackKeyForGender(taskGenderScope);
            const patch: Record<string, any> = {};
            const existingTrack = recRaw[trackKey];
            if (existingTrack && existingTrack.currentAssistantTaskId === taskId) {
              patch[trackKey] = {
                ...existingTrack,
                currentAssistantTaskId: null,
                currentAssistantUid: null,
                currentAssistantName: null,
                currentAssistantRollNumber: null,
                currentAssistantStatus: 'revoked',
                currentAssistantExpiresAt: null,
                currentAssistantExpiresAtMs: null,
              };
            }
            if (recRaw.currentAssistantTaskId === taskId) {
              patch.currentAssistantTaskId = null;
              patch.currentAssistantUid = null;
              patch.currentAssistantName = null;
              patch.currentAssistantRollNumber = null;
              patch.currentAssistantStatus = 'revoked';
              patch.currentAssistantExpiresAt = null;
              patch.currentAssistantExpiresAtMs = null;
            }
            if (Object.keys(patch).length > 0) {
              patch.updatedAt = nowIso;
              await txPatchDocSafe(tx, 'attendanceSessions', existingTask.attendanceRecordId, patch);
            }
          }

          const auditId = generateId('ataud');
          const auditEvent: AttendanceAuditEventDoc = {
            id: auditId,
            attendanceRecordId: existingTask.attendanceRecordId,
            attendanceDate: existingTask.attendanceDate,
            classId: existingTask.classId,
            sectionId: existingTask.sectionId,
            actorUid: caller.uid,
            actorName,
            actorRole,
            operation: 'assistant_revoked',
            taskId,
            affectedStudentUid: existingTask.assistantUid,
            previousValue: { status: existingTask.status },
            newValue: { status: 'revoked', reason },
            details: `${actorName} revoked temporary ${taskGenderScope} attendance assistant ${existingTask.assistantName} (${existingTask.assistantRollNumber}). All previously saved entries were preserved.`,
            createdAt: nowIso,
          };
          await tx.setDoc('attendanceAudit', auditId, auditEvent);

          return updatedTask;
        }
      );

      res.json({ success: true, task: result });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 5. GET /api/attendance/assistant/active-task (getActiveAttendanceAssistantTask)
  // ---------------------------------------------------------------------------
  router.get('/assistant/active-task', async (req: Request, res: Response) => {
    let callerUid = '';
    try {
      const caller = await authenticate(req);
      if (!caller) {
        throw new ApiError(401, 'UNAUTHENTICATED', 'Authentication required for attendance operations.');
      }
      callerUid = caller.uid;
      const nowMs = getNowMs();

      const cached = assistantActiveTasksCache.get(caller.uid);
      if (
        cached &&
        nowMs - cached.fetchedAtMs >= 0 &&
        nowMs - cached.fetchedAtMs < ATTENDANCE_ACTIVE_TASK_CACHE_TTL_MS &&
        cached.tasks.every((task) => isAttendanceAssistantTaskEffectivelyActive(task, nowMs))
      ) {
        res.json({
          serverTimeMs: nowMs,
          activeTask: cached.tasks[0] || null,
          activeTasks: cached.tasks,
          cached: true,
        });
        return;
      }

      if (nowMs < assistantTasksQuotaCooldownUntilMs) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((assistantTasksQuotaCooldownUntilMs - nowMs) / 1000)
        );
        res.setHeader('Retry-After', String(retryAfterSeconds));
        res.status(429).json({
          error: 'Database read quota is temporarily exhausted. Please try again shortly.',
          code: 'FIRESTORE_QUOTA_EXHAUSTED',
          retryable: true,
          retryAfterSeconds,
        });
        return;
      }

      let pending = assistantActiveTasksInFlight.get(caller.uid);
      if (!pending) {
        pending = (async () => {
          const rawTasks = await queryDocsWithFallback(
            db,
            'attendanceAssistantTasks',
            [{ field: 'assistantUid', value: caller.uid }],
            caller.idToken,
            30
          );

          const activeTasks: AttendanceAssistantTaskDoc[] = [];
          for (const row of rawTasks) {
            const task = await expireTaskIfNeeded(
              db,
              { ...(row.data as AttendanceAssistantTaskDoc), id: row.id },
              nowMs,
              caller.idToken
            );
            if (!isAttendanceAssistantTaskEffectivelyActive(task, nowMs)) continue;

            // Also check parent daily record track is not already confirmed
            const recRaw = await db
              .getDoc('attendanceSessions', task.attendanceRecordId, caller.idToken)
              .catch(() => null);
            if (recRaw) {
              const hydratedRec = hydrateDailyRecordFromRaw(recRaw, task.attendanceRecordId);
              const taskScope: AttendanceGenderScope =
                task.genderScope === 'female' ? 'female' : 'male';
              if (isTrackFinalized(hydratedRec, taskScope)) {
                continue;
              }
            }

            activeTasks.push(task);
          }

          activeTasks.sort((a, b) => (b.assignedAt || '').localeCompare(a.assignedAt || ''));
          assistantActiveTasksCache.set(caller.uid, {
            fetchedAtMs: getNowMs(),
            tasks: activeTasks,
          });
          if (assistantActiveTasksCache.size > 500) {
            const oldestKey = assistantActiveTasksCache.keys().next().value;
            if (oldestKey) assistantActiveTasksCache.delete(oldestKey);
          }
          return activeTasks;
        })();
        assistantActiveTasksInFlight.set(caller.uid, pending);
      }

      const activeTasks = await pending;
      res.json({
        serverTimeMs: nowMs,
        activeTask: activeTasks[0] || null,
        activeTasks,
      });
    } catch (err) {
      if (isFirestoreQuotaError(err)) {
        assistantTasksQuotaCooldownUntilMs = getNowMs() + ATTENDANCE_ACTIVE_TASK_QUOTA_COOLDOWN_MS;
      }
      handleError(res, err);
    } finally {
      if (callerUid) assistantActiveTasksInFlight.delete(callerUid);
    }
  });

  // ---------------------------------------------------------------------------
  // 6. GET /api/attendance/workspace (getAttendanceWorkspace)
  // ---------------------------------------------------------------------------
  router.get('/workspace', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const taskId = String(req.query.taskId || '').trim();
      const requestedDate = String(req.query.date || '').trim() || getKarachiDateString(nowMs);
      const requestedClass = String(req.query.classId || '').trim();

      let actorRole: 'cr' | 'gr' | 'assistant' | 'master_admin' = 'cr';
      let genderScope: AttendanceGenderScope | 'all' = 'all';
      let activeTask: AttendanceAssistantTaskDoc | null = null;
      let sectionScope: {
        assignedClass: string;
        classId: string;
        className: string;
        sectionId: string;
        sectionName: string;
        academicSession: string | null;
      };
      let attendanceDate = requestedDate;
      let recordId = '';

      if (taskId) {
        const taskRaw = await db
          .getDoc('attendanceAssistantTasks', taskId, caller.idToken)
          .catch(() => null);
        if (!taskRaw) {
          throw new ApiError(404, 'TASK_NOT_FOUND', 'Attendance assistant task not found.');
        }
        const task = await expireTaskIfNeeded(
          db,
          { ...(taskRaw as AttendanceAssistantTaskDoc), id: taskId },
          nowMs,
          caller.idToken
        );

        if (task.assistantUid !== caller.uid) {
          throw new ApiError(
            403,
            'TASK_OWNER_MISMATCH',
            'You are not the assigned assistant for this temporary attendance task.'
          );
        }
        if (!isAttendanceAssistantTaskEffectivelyActive(task, nowMs)) {
          throw new ApiError(
            403,
            'ASSISTANT_TASK_INACTIVE',
            task.status === 'submitted'
              ? 'You have already submitted attendance for this task. Your temporary access has ended.'
              : task.status === 'revoked'
              ? `Your temporary attendance assistant access was revoked by your ${task.representativeRole === 'gr' ? 'GR' : 'CR'}.`
              : 'Your temporary attendance assistant access has expired.'
          );
        }

        actorRole = 'assistant';
        genderScope = task.genderScope === 'female' ? 'female' : 'male';
        activeTask = task;
        attendanceDate = task.attendanceDate;
        recordId = task.attendanceRecordId;
        sectionScope = {
          assignedClass: task.assignedClass || task.classId,
          classId: task.academicClassId || '',
          className: task.className || task.classId,
          sectionId: task.sectionId,
          sectionName: task.sectionName,
          academicSession: null,
        };
      } else {
        const crScope = await resolveActiveCRScope(db, caller, profile);
        if (crScope) {
          if (
            requestedClass &&
            normalizeAcademicKey(requestedClass) !== normalizeAcademicKey(crScope.assignedClass)
          ) {
            throw new ApiError(
              403,
              'CROSS_SECTION_FORBIDDEN',
              `You can only open attendance workspace for your assigned section (${crScope.assignedClass}).`
            );
          }
          actorRole = crScope.role;
          genderScope = crScope.genderScope;
          sectionScope = crScope;
        } else if (isAdmin && requestedClass) {
          actorRole = 'master_admin';
          const qg = String(req.query.genderScope || '').trim().toLowerCase();
          genderScope = qg === 'male' || qg === 'female' ? qg : 'all';
          sectionScope = {
            assignedClass: requestedClass,
            classId: '',
            className: requestedClass,
            sectionId: String(req.query.sectionId || ''),
            sectionName: '',
            academicSession: null,
          };
        } else {
          throw new ApiError(
            403,
            'UNAUTHORIZED_WORKSPACE',
            'You do not have active CR, GR, or Attendance Assistant authorization for this attendance workspace.'
          );
        }
        recordId = getDeterministicDailyAttendanceId(sectionScope.assignedClass, attendanceDate);
      }

      const [cutoffHHmm, scheduleBundle, existingRaw, roster] = await Promise.all([
        loadAttendanceCutoffConfig(db, caller.idToken),
        loadPublishedScheduleAndOverrides(db, sectionScope.assignedClass, caller.idToken),
        db.getDoc('attendanceSessions', recordId, caller.idToken).catch(() => null),
        resolveSectionRoster(db, sectionScope, caller.idToken),
      ]);

      let record: DailyAttendanceRecordDoc;
      if (existingRaw) {
        record = hydrateDailyRecordFromRaw(existingRaw, recordId);
        // Backfill any newly enrolled active students into draft/in_progress roster without overwriting marked rows
        if (!isTrackFinalized(record, genderScope) && roster.length > 0) {
          let addedNew = false;
          const nextEntries = { ...record.entries };
          const nextRoster = [...record.rosterSnapshot];
          const existingUids = new Set(Object.keys(nextEntries));
          for (const m of roster) {
            if (!existingUids.has(m.studentUid)) {
              addedNew = true;
              nextEntries[m.studentUid] = {
                studentUid: m.studentUid,
                enrollmentId: m.enrollmentId,
                studentName: m.studentName,
                rollNumber: m.rollNumber,
                studentEmail: m.studentEmail || '',
                gender: normalizeAttendanceEntryGender(m.gender),
                status: 'unmarked',
                markedByUid: null,
                markedByName: null,
                markedByRole: null,
                markedAt: null,
                updatedByUid: null,
                updatedByName: null,
                updatedAt: null,
                revision: 0,
              };
              nextRoster.push({
                studentUid: m.studentUid,
                enrollmentId: m.enrollmentId,
                studentName: m.studentName,
                rollNumber: m.rollNumber,
                studentEmail: m.studentEmail,
                gender: normalizeAttendanceEntryGender(m.gender),
              });
            }
          }
          if (addedNew) {
            const counts = computeAttendanceEntryCounts(nextEntries);
            record = {
              ...record,
              rosterSnapshot: nextRoster,
              entries: nextEntries,
              totalEnrolled: counts.total,
              presentCount: counts.present,
              absentCount: counts.absent,
              lateCount: counts.late,
              unmarkedCount: counts.unmarked,
              attendancePercentage: counts.attendancePercentage,
              maleTrack: buildTrackStateFromEntries(nextEntries, 'male', record.maleTrack),
              femaleTrack: buildTrackStateFromEntries(nextEntries, 'female', record.femaleTrack),
            };
          }
        }
      } else {
        const cutoffAtMs = computeKarachiDayCutoffMs(attendanceDate, cutoffHHmm);
        const evalInit = evaluateLiveTimetableAttendanceState({
          schedule: scheduleBundle.schedule,
          overrides: scheduleBundle.overrides,
          existingDailyRecord: null,
          nowMs,
          targetDate: attendanceDate,
          cutoffHHmm,
        });
        const src =
          evalInit.liveSession || evalInit.previousPendingSession || evalInit.nextSession || null;
        const karachi = getKarachiDateTime(new Date(nowMs));
        record = buildInitialDailyAttendanceRecord({
          recordId,
          assignedClass: sectionScope.assignedClass,
          academicClassId: sectionScope.classId,
          className: sectionScope.className,
          sectionId: sectionScope.sectionId,
          sectionName: sectionScope.sectionName,
          academicSession: sectionScope.academicSession,
          attendanceDate,
          dayOfWeek: WEEKDAY_FULL_NAMES[karachi.weekday] || karachi.weekday,
          cutoffHHmm,
          cutoffAtMs,
          roster: roster.map((r) => ({
            studentUid: r.studentUid,
            enrollmentId: r.enrollmentId,
            studentName: r.studentName,
            rollNumber: r.rollNumber,
            studentEmail: r.studentEmail,
            gender: normalizeAttendanceEntryGender(r.gender),
          })),
          sourceSession: src,
          actorUid: caller.uid,
          actorName: String(profile?.name || caller.email || 'Authorized User'),
          actorEmail: caller.email,
          nowIso,
        });
      }

      const trackFinalized = isTrackFinalized(record, genderScope);

      if (actorRole === 'assistant' && trackFinalized) {
        throw new ApiError(
          403,
          'ATTENDANCE_ALREADY_CONFIRMED',
          `Official ${genderScope === 'female' ? 'Girls (GR)' : 'Boys (CR)'} daily attendance for this date has already been confirmed. Temporary access is no longer active.`
        );
      }

      const evalDailyRecord =
        genderScope === 'male' || genderScope === 'female'
          ? {
              ...record,
              finalized: trackFinalized,
              workflowStatus:
                getTrackState(record, genderScope)?.workflowStatus || record.workflowStatus,
            }
          : record;

      const timetable = evaluateLiveTimetableAttendanceState({
        schedule: scheduleBundle.schedule,
        overrides: scheduleBundle.overrides,
        existingDailyRecord: evalDailyRecord,
        nowMs,
        targetDate: attendanceDate,
        cutoffHHmm,
      });

      const scopedEntries = filterEntriesByGenderScope(record.entries, genderScope);
      const sortedEntries = sortAttendanceEntries(Object.values(scopedEntries)).map((entry) => ({
        ...entry,
        // Assistants only see restricted projection (no student emails)
        studentEmail: actorRole === 'assistant' ? undefined : entry.studentEmail,
        isOwnRow: entry.studentUid === caller.uid,
        canEdit: !trackFinalized,
      }));

      // Load share history for this record
      const shareDocs = await queryDocsWithFallback(
        db,
        'attendanceShareHistory',
        [{ field: 'attendanceRecordId', value: recordId }],
        caller.idToken,
        25
      );
      const shareHistory = shareDocs
        .map((d) => ({ ...(d.data as AttendanceShareHistoryDoc), id: d.id }))
        .sort((a, b) => (b.initiatedAt || '').localeCompare(a.initiatedAt || ''));

      // Load active task for this representative's gender track
      const trackTaskId =
        genderScope === 'female'
          ? record.femaleTrack?.currentAssistantTaskId
          : genderScope === 'male'
          ? record.maleTrack?.currentAssistantTaskId || record.currentAssistantTaskId
          : record.currentAssistantTaskId;

      if (actorRole !== 'assistant' && trackTaskId) {
        const recTaskRaw = await db
          .getDoc('attendanceAssistantTasks', trackTaskId, caller.idToken)
          .catch(() => null);
        if (recTaskRaw) {
          activeTask = await expireTaskIfNeeded(
            db,
            { ...(recTaskRaw as AttendanceAssistantTaskDoc), id: trackTaskId },
            nowMs,
            caller.idToken
          );
        }
      }

      res.json({
        serverTimeMs: nowMs,
        actorRole,
        genderScope,
        attendanceRecordId: recordId,
        timetable,
        dailyRecord: {
          ...record,
          // Keep payload clean for assistant
          entries: undefined,
        },
        rows: sortedEntries,
        counts: computeAttendanceEntryCounts(scopedEntries),
        activeTask:
          activeTask && isAttendanceAssistantTaskEffectivelyActive(activeTask, nowMs)
            ? activeTask
            : null,
        latestTask: activeTask,
        shareHistory,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 7. POST /api/attendance/draft (saveAttendanceDraft)
  // ---------------------------------------------------------------------------
  router.post('/draft', async (req: Request, res: Response) => {
    try {
      const { caller, profile } = await requireAuth(req);
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const body = req.body || {};

      const taskId = body.taskId ? String(body.taskId).trim() : '';
      const requestedDate = String(body.attendanceDate || '').trim() || getKarachiDateString(nowMs);
      const requestedClass = String(body.classId || '').trim();
      const incomingEntries = Array.isArray(body.entries) ? body.entries : [];
      const selectedScheduledSessionId = body.scheduledSessionId
        ? String(body.scheduledSessionId).trim()
        : null;

      let actorRole: 'cr' | 'gr' | 'assistant' = 'cr';
      let genderScope: AttendanceGenderScope = 'male';
      let actorName = String(profile?.name || caller.email || 'Authorized User');
      let sectionScope: {
        assignedClass: string;
        classId: string;
        className: string;
        sectionId: string;
        sectionName: string;
        academicSession: string | null;
      };
      let attendanceDate = requestedDate;
      let recordId = '';
      let activeTask: AttendanceAssistantTaskDoc | null = null;

      if (taskId) {
        const taskRaw = await db
          .getDoc('attendanceAssistantTasks', taskId, caller.idToken)
          .catch(() => null);
        if (!taskRaw) {
          throw new ApiError(404, 'TASK_NOT_FOUND', 'Attendance assistant task not found.');
        }
        const task = await expireTaskIfNeeded(
          db,
          { ...(taskRaw as AttendanceAssistantTaskDoc), id: taskId },
          nowMs,
          caller.idToken
        );
        if (task.assistantUid !== caller.uid) {
          throw new ApiError(403, 'TASK_OWNER_MISMATCH', 'You are not assigned to this attendance task.');
        }
        if (!isAttendanceAssistantTaskEffectivelyActive(task, nowMs)) {
          throw new ApiError(
            403,
            'ASSISTANT_TASK_INACTIVE',
            task.status === 'revoked'
              ? 'Your temporary attendance assistant access was revoked.'
              : task.status === 'submitted'
              ? `Attendance was already submitted to your ${task.representativeRole === 'gr' ? 'GR' : 'CR'}. Editing is closed.`
              : 'Your temporary attendance assistant access has expired.'
          );
        }
        actorRole = 'assistant';
        genderScope = task.genderScope === 'female' ? 'female' : 'male';
        actorName = task.assistantName || actorName;
        activeTask = task;
        attendanceDate = task.attendanceDate;
        recordId = task.attendanceRecordId;
        sectionScope = {
          assignedClass: task.assignedClass || task.classId,
          classId: task.academicClassId || '',
          className: task.className || task.classId,
          sectionId: task.sectionId,
          sectionName: task.sectionName,
          academicSession: null,
        };
      } else {
        const crScope = await resolveActiveCRScope(db, caller, profile);
        if (!crScope) {
          throw new ApiError(
            403,
            'UNAUTHORIZED_SAVE',
            'Only an active CR, GR, or assigned Attendance Assistant can save attendance entries.'
          );
        }
        if (
          requestedClass &&
          normalizeAcademicKey(requestedClass) !== normalizeAcademicKey(crScope.assignedClass)
        ) {
          throw new ApiError(
            403,
            'CROSS_SECTION_FORBIDDEN',
            `You are only authorized to mark attendance for ${crScope.assignedClass}.`
          );
        }
        actorRole = crScope.role;
        genderScope = crScope.genderScope;
        sectionScope = crScope;
        recordId = getDeterministicDailyAttendanceId(sectionScope.assignedClass, attendanceDate);
      }

      // Enforce live timetable rules (server clock in Asia/Karachi)
      const [cutoffHHmm, scheduleBundle, roster] = await Promise.all([
        loadAttendanceCutoffConfig(db, caller.idToken),
        loadPublishedScheduleAndOverrides(db, sectionScope.assignedClass, caller.idToken),
        resolveSectionRoster(db, sectionScope, caller.idToken),
      ]);

      const cutoffAtMs = computeKarachiDayCutoffMs(attendanceDate, cutoffHHmm);
      if (nowMs > cutoffAtMs) {
        throw new ApiError(
          403,
          'CUTOFF_EXPIRED',
          `Attendance cutoff (${cutoffHHmm} PKT) has passed for ${attendanceDate}.`
        );
      }

      // Validate timetable availability before allowing draft writes
      const existingPreRaw = await db
        .getDoc('attendanceSessions', recordId, caller.idToken)
        .catch(() => null);
      const existingPre = existingPreRaw
        ? hydrateDailyRecordFromRaw(existingPreRaw, recordId)
        : null;

      const evalPreRecord = existingPre
        ? {
            ...existingPre,
            finalized: isTrackFinalized(existingPre, genderScope),
            workflowStatus:
              getTrackState(existingPre, genderScope)?.workflowStatus || existingPre.workflowStatus,
          }
        : null;

      const evalState = evaluateLiveTimetableAttendanceState({
        schedule: scheduleBundle.schedule,
        overrides: scheduleBundle.overrides,
        existingDailyRecord: evalPreRecord,
        nowMs,
        targetDate: attendanceDate,
        cutoffHHmm,
      });

      if (evalState.mode === 'schedule_conflict') {
        throw new ApiError(
          409,
          'SCHEDULE_CONFLICT',
          'Overlapping classes are scheduled right now. Resolve the timetable conflict before marking attendance.'
        );
      }
      if (evalState.mode === 'before_class') {
        throw new ApiError(
          403,
          'BEFORE_CLASS_START',
          evalState.statusMessage || 'Attendance cannot be marked before the scheduled class begins.'
        );
      }
      if (evalState.mode === 'no_classes') {
        throw new ApiError(
          403,
          'NO_SCHEDULED_CLASS',
          evalState.statusMessage || 'No active scheduled class exists for this date.'
        );
      }
      if (evalState.mode === 'completed') {
        throw new ApiError(
          409,
          'ATTENDANCE_ALREADY_CONFIRMED',
          `Official ${genderScope === 'female' ? 'Girls (GR)' : 'Boys (CR)'} daily attendance for this date is already confirmed.`
        );
      }

      // Validate every incoming row strictly BEFORE transaction (including strict gender scope!)
      const rosterByUid = new Map(roster.map((m) => [m.studentUid, m]));
      const validatedUpdates: Array<{
        studentUid: string;
        status: AttendanceEntryStatus;
        notes?: string;
      }> = [];

      for (const rawItem of incomingEntries) {
        const studentUid = String(rawItem?.studentUid || '').trim();
        const status = String(rawItem?.status || '').trim() as AttendanceEntryStatus;
        const notes = rawItem?.notes !== undefined ? String(rawItem.notes).trim() : undefined;

        if (!studentUid) {
          throw new ApiError(400, 'INVALID_STUDENT_UID', 'Each attendance entry must include studentUid.');
        }
        if (!VALID_ENTRY_STATUSES.has(status)) {
          throw new ApiError(
            400,
            'INVALID_ENTRY_STATUS',
            `Invalid attendance status "${status}". Allowed: present, absent, late, unmarked.`
          );
        }
        const rosterMember = rosterByUid.get(studentUid);
        const existingEntry = existingPre?.entries?.[studentUid];
        if (!rosterMember && !existingEntry) {
          throw new ApiError(
            400,
            'INVALID_ROSTER_STUDENT',
            `Student UID "${studentUid}" does not belong to section ${sectionScope.assignedClass}.`
          );
        }
        const studentGender = normalizeAttendanceEntryGender(
          rosterMember?.gender ?? existingEntry?.gender
        );
        if (studentGender !== genderScope) {
          throw new ApiError(
            403,
            'FORBIDDEN_GENDER_SCOPE',
            genderScope === 'female'
              ? 'GR / Female Attendance Assistant can only mark attendance for Female students.'
              : 'CR / Male Attendance Assistant can only mark attendance for Male students.'
          );
        }
        validatedUpdates.push({ studentUid, status, notes });
      }

      const trackKey = getTrackKeyForGender(genderScope);

      const txResult = await db.runTransaction(
        caller.idToken,
        async (tx: TeacherInvitationTxContext) => {
          // Re-verify assistant task inside transaction (prevents race with CR/GR revoke/replace!)
          if (actorRole === 'assistant' && activeTask) {
            const freshTaskRaw = await tx.getDoc('attendanceAssistantTasks', activeTask.id);
            if (!freshTaskRaw) {
              throw new ApiError(404, 'TASK_NOT_FOUND', 'Attendance assistant task no longer exists.');
            }
            const freshTask = { ...(freshTaskRaw as AttendanceAssistantTaskDoc), id: activeTask.id };
            if (!isAttendanceAssistantTaskEffectivelyActive(freshTask, nowMs)) {
              throw new ApiError(
                403,
                'ASSISTANT_TASK_INACTIVE',
                'Your temporary attendance assistant access is no longer active.'
              );
            }
          }

          const rawRecord = await tx.getDoc('attendanceSessions', recordId);
          const sourceSession =
            (selectedScheduledSessionId
              ? evalState.allDaySessions.find(
                  (s) =>
                    s.scheduledSessionId === selectedScheduledSessionId && s.status !== 'cancelled'
                )
              : null) ||
            evalState.liveSession ||
            evalState.previousPendingSession ||
            null;

          let record: DailyAttendanceRecordDoc;
          if (rawRecord) {
            record = hydrateDailyRecordFromRaw(rawRecord, recordId);
            if (isTrackFinalized(record, genderScope)) {
              throw new ApiError(
                409,
                'ATTENDANCE_ALREADY_CONFIRMED',
                `Official ${genderScope === 'female' ? 'Girls (GR)' : 'Boys (CR)'} daily attendance is already confirmed and locked.`
              );
            }
            // Populate source session metadata if record was pre-created before live class began
            if (!record.sourceScheduledSessionId && sourceSession) {
              record.sourceScheduledSessionId = sourceSession.scheduledSessionId;
              record.sourceSubjectId = sourceSession.subjectId;
              record.sourceSubjectName = sourceSession.subjectName;
              record.sourceSubjectCode = sourceSession.subjectCode;
              record.sourceTeacherUid = sourceSession.teacherUid || null;
              record.sourceTeacherAssignmentId = sourceSession.teacherAssignmentId || null;
              record.sourceTeacherName = sourceSession.teacherName;
              record.sourceRoom = sourceSession.room;
              record.sourceStartTime = sourceSession.startTime;
              record.sourceEndTime = sourceSession.endTime;
              record.sourceDisplayTime = sourceSession.displayTime;
              record.subjectId = sourceSession.subjectId;
              record.subjectName = sourceSession.subjectName;
              record.subjectCode = sourceSession.subjectCode;
              record.teacherName = sourceSession.teacherName;
              record.room = sourceSession.room;
              record.startTime = sourceSession.startTime;
              record.endTime = sourceSession.endTime;
              record.displayTime = sourceSession.displayTime;
            }
          } else {
            const karachi = getKarachiDateTime(new Date(nowMs));
            record = buildInitialDailyAttendanceRecord({
              recordId,
              assignedClass: sectionScope.assignedClass,
              academicClassId: sectionScope.classId,
              className: sectionScope.className,
              sectionId: sectionScope.sectionId,
              sectionName: sectionScope.sectionName,
              academicSession: sectionScope.academicSession,
              attendanceDate,
              dayOfWeek: WEEKDAY_FULL_NAMES[karachi.weekday] || karachi.weekday,
              cutoffHHmm,
              cutoffAtMs,
              roster: roster.map((r) => ({
                studentUid: r.studentUid,
                enrollmentId: r.enrollmentId,
                studentName: r.studentName,
                rollNumber: r.rollNumber,
                studentEmail: r.studentEmail,
                gender: normalizeAttendanceEntryGender(r.gender),
              })),
              sourceSession,
              actorUid: caller.uid,
              actorName,
              actorEmail: caller.email,
              nowIso,
            });
          }

          // Merge ONLY the caller's gender entries — opposite gender entries are untouched!
          const nextEntries: Record<string, DailyAttendanceEntry> = { ...record.entries };
          let changedCount = 0;

          for (const upd of validatedUpdates) {
            const rosterMember = rosterByUid.get(upd.studentUid);
            const existing = nextEntries[upd.studentUid] || {
              studentUid: upd.studentUid,
              enrollmentId: rosterMember?.enrollmentId || `enr_${upd.studentUid}`,
              studentName: rosterMember?.studentName || 'Student',
              rollNumber: rosterMember?.rollNumber || upd.studentUid,
              studentEmail: rosterMember?.studentEmail || '',
              gender: genderScope,
              status: 'unmarked' as AttendanceEntryStatus,
              markedByUid: null,
              markedByName: null,
              markedByRole: null,
              markedAt: null,
              updatedByUid: null,
              updatedByName: null,
              updatedAt: null,
              revision: 0,
            };

            const statusChanged = existing.status !== upd.status;
            const notesChanged = upd.notes !== undefined && existing.notes !== upd.notes;
            if (!statusChanged && !notesChanged) continue;

            changedCount += 1;
            const hadOriginalMarker = Boolean(existing.markedByUid);

            nextEntries[upd.studentUid] = {
              ...existing,
              gender:
                genderScope === 'all'
                  ? normalizeAttendanceEntryGender(existing.gender)
                  : genderScope,
              status: upd.status,
              notes: upd.notes !== undefined ? upd.notes : existing.notes,
              // Preserve original markedByUid/markedByName/markedByRole/markedAt once set!
              markedByUid: hadOriginalMarker
                ? existing.markedByUid
                : upd.status === 'unmarked'
                ? null
                : caller.uid,
              markedByName: hadOriginalMarker
                ? existing.markedByName
                : upd.status === 'unmarked'
                ? null
                : actorName,
              markedByRole: hadOriginalMarker
                ? existing.markedByRole
                : upd.status === 'unmarked'
                ? null
                : actorRole,
              markedAt: hadOriginalMarker
                ? existing.markedAt
                : upd.status === 'unmarked'
                ? null
                : nowIso,
              updatedByUid: caller.uid,
              updatedByName: actorName,
              updatedAt: nowIso,
              revision: (existing.revision || 0) + 1,
            };
          }

          const combinedCounts = computeAttendanceEntryCounts(nextEntries);
          const scopedCounts = computeGenderTrackSummary(nextEntries, genderScope);
          const prevTrack = getTrackState(record, genderScope);

          const nextTrackWorkflowStatus: AttendanceGenderTrackState['workflowStatus'] =
            prevTrack?.workflowStatus === 'awaiting_cr_review' && (actorRole === 'cr' || actorRole === 'gr')
              ? 'awaiting_cr_review'
              : (scopedCounts.marked ?? 0) > 0
              ? 'in_progress'
              : 'draft';

          const updatedTrack = buildTrackStateFromEntries(nextEntries, genderScope, {
            ...(prevTrack || {}),
            workflowStatus: nextTrackWorkflowStatus,
            currentAssistantStatus:
              actorRole === 'assistant' ? 'in_progress' : prevTrack?.currentAssistantStatus ?? null,
          });

          const otherTrackKey = genderScope === 'female' ? 'maleTrack' : 'femaleTrack';
          const otherTrack = buildTrackStateFromEntries(
            nextEntries,
            genderScope === 'female' ? 'male' : 'female',
            record[otherTrackKey]
          );

          const nextMaleTrack = genderScope === 'male' ? updatedTrack : otherTrack;
          const nextFemaleTrack = genderScope === 'female' ? updatedTrack : otherTrack;

          const nextWorkflowStatus: DailyAttendanceRecordDoc['workflowStatus'] =
            record.workflowStatus === 'awaiting_cr_review' && (actorRole === 'cr' || actorRole === 'gr')
              ? 'awaiting_cr_review'
              : combinedCounts.marked > 0
              ? 'in_progress'
              : 'draft';

          const updatedRecord: DailyAttendanceRecordDoc = {
            ...record,
            entries: nextEntries,
            records: buildBackwardCompatibleRecordsMap(nextEntries, true),
            totalEnrolled: combinedCounts.total,
            presentCount: combinedCounts.present,
            absentCount: combinedCounts.absent,
            lateCount: combinedCounts.late,
            unmarkedCount: combinedCounts.unmarked,
            attendancePercentage: combinedCounts.attendancePercentage,
            maleTrack: nextMaleTrack,
            femaleTrack: nextFemaleTrack,
            workflowStatus: nextWorkflowStatus,
            currentAssistantStatus:
              actorRole === 'assistant' && record.currentAssistantTaskId === activeTask?.id
                ? 'in_progress'
                : record.currentAssistantStatus,
            revision: record.revision + 1,
            updatedAt: nowIso,
          };

          await tx.setDoc('attendanceSessions', recordId, updatedRecord);

          if (actorRole === 'assistant' && activeTask) {
            await txPatchDocSafe(tx, 'attendanceAssistantTasks', activeTask.id, {
              status: 'in_progress',
              startedAt: activeTask.startedAt || nowIso,
              updatedAt: nowIso,
            });
          }

          const auditId = generateId('ataud');
          await tx.setDoc('attendanceAudit', auditId, {
            id: auditId,
            attendanceRecordId: recordId,
            attendanceDate,
            classId: sectionScope.assignedClass,
            sectionId: sectionScope.sectionId,
            actorUid: caller.uid,
            actorName,
            actorRole,
            operation: (actorRole === 'cr' || actorRole === 'gr') && prevTrack?.submittedAt ? 'cr_entry_edited' : 'draft_saved',
            taskId: activeTask?.id || null,
            newValue: {
              genderScope,
              changedCount,
              present: scopedCounts.present,
              absent: scopedCounts.absent,
              late: scopedCounts.late,
              unmarked: scopedCounts.unmarked,
            },
            details: `${actorName} (${actorRole}, ${genderScope} track) saved ${changedCount} attendance update(s) for ${sectionScope.assignedClass} (${attendanceDate}). Present: ${scopedCounts.present}, Absent: ${scopedCounts.absent}, Unmarked: ${scopedCounts.unmarked}.`,
            createdAt: nowIso,
          } satisfies AttendanceAuditEventDoc);

          return { record: updatedRecord, scopedCounts, changedCount };
        }
      );

      const scopedEntries = filterEntriesByGenderScope(txResult.record.entries, genderScope);
      res.json({
        success: true,
        genderScope,
        savedCount: txResult.changedCount,
        counts: txResult.scopedCounts,
        workflowStatus:
          getTrackState(txResult.record, genderScope)?.workflowStatus ||
          txResult.record.workflowStatus,
        rows: sortAttendanceEntries(Object.values(scopedEntries)).map((entry) => ({
          ...entry,
          studentEmail: actorRole === 'assistant' ? undefined : entry.studentEmail,
          isOwnRow: entry.studentUid === caller.uid,
          canEdit: !isTrackFinalized(txResult.record, genderScope),
        })),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 8. POST /api/attendance/submit-to-cr (submitAttendanceToCR)
  // ---------------------------------------------------------------------------
  router.post('/submit-to-cr', async (req: Request, res: Response) => {
    try {
      const { caller } = await requireAuth(req);
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const body = req.body || {};

      const taskId = String(body.taskId || '').trim();
      const incomingEntries = Array.isArray(body.entries) ? body.entries : [];

      if (!taskId) {
        throw new ApiError(400, 'TASK_ID_REQUIRED', 'Assistant task ID is required to submit attendance.');
      }

      const taskRaw = await db
        .getDoc('attendanceAssistantTasks', taskId, caller.idToken)
        .catch(() => null);
      if (!taskRaw) {
        throw new ApiError(404, 'TASK_NOT_FOUND', 'Attendance assistant task not found.');
      }
      const task = await expireTaskIfNeeded(
        db,
        { ...(taskRaw as AttendanceAssistantTaskDoc), id: taskId },
        nowMs,
        caller.idToken
      );

      if (task.assistantUid !== caller.uid) {
        throw new ApiError(
          403,
          'TASK_OWNER_MISMATCH',
          'Only the assigned attendance assistant can submit this task.'
        );
      }

      const taskGenderScope: AttendanceGenderScope =
        task.genderScope === 'female' ? 'female' : 'male';
      const repLabel = taskGenderScope === 'female' ? 'GR' : 'CR';
      const trackKey = getTrackKeyForGender(taskGenderScope);

      // Idempotent handling: if already submitted by this same assistant, return cleanly
      if (task.status === 'submitted') {
        const recRaw = await db
          .getDoc('attendanceSessions', task.attendanceRecordId, caller.idToken)
          .catch(() => null);
        const rec = recRaw ? hydrateDailyRecordFromRaw(recRaw, task.attendanceRecordId) : null;
        res.json({
          success: true,
          alreadySubmitted: true,
          message: `Attendance submitted successfully to your ${repLabel}. Your temporary access has ended.`,
          task,
          counts: rec ? computeGenderTrackSummary(rec.entries, taskGenderScope) : null,
        });
        return;
      }

      if (!isAttendanceAssistantTaskEffectivelyActive(task, nowMs)) {
        throw new ApiError(
          403,
          'ASSISTANT_TASK_INACTIVE',
          task.status === 'revoked'
            ? `Your temporary attendance assistant access was revoked by your ${repLabel}.`
            : 'Your temporary attendance assistant access has expired.'
        );
      }

      // Validate any final entries submitted alongside the submit call
      for (const rawItem of incomingEntries) {
        const studentUid = String(rawItem?.studentUid || '').trim();
        const status = String(rawItem?.status || '').trim() as AttendanceEntryStatus;
        if (!studentUid || !VALID_ENTRY_STATUSES.has(status)) {
          throw new ApiError(400, 'INVALID_ENTRY', 'Invalid student attendance entry in submission payload.');
        }
      }

      const txResult = await db.runTransaction(
        caller.idToken,
        async (tx: TeacherInvitationTxContext) => {
          const freshTaskRaw = await tx.getDoc('attendanceAssistantTasks', taskId);
          if (!freshTaskRaw) {
            throw new ApiError(404, 'TASK_NOT_FOUND', 'Attendance assistant task no longer exists.');
          }
          const freshTask = { ...(freshTaskRaw as AttendanceAssistantTaskDoc), id: taskId };

          if (freshTask.status === 'submitted') {
            const recRaw = await tx.getDoc('attendanceSessions', freshTask.attendanceRecordId);
            const rec = recRaw
              ? hydrateDailyRecordFromRaw(recRaw, freshTask.attendanceRecordId)
              : null;
            return {
              alreadySubmitted: true,
              task: freshTask,
              counts: rec ? computeGenderTrackSummary(rec.entries, taskGenderScope) : null,
            };
          }

          if (!isAttendanceAssistantTaskEffectivelyActive(freshTask, nowMs)) {
            throw new ApiError(
              403,
              'ASSISTANT_TASK_INACTIVE',
              'Temporary attendance assistant access is no longer active.'
            );
          }

          const recRaw = await tx.getDoc('attendanceSessions', freshTask.attendanceRecordId);
          if (!recRaw) {
            throw new ApiError(404, 'ATTENDANCE_RECORD_NOT_FOUND', 'Daily attendance record not found.');
          }
          const record = hydrateDailyRecordFromRaw(recRaw, freshTask.attendanceRecordId);
          if (isTrackFinalized(record, taskGenderScope)) {
            throw new ApiError(
              409,
              'ATTENDANCE_ALREADY_CONFIRMED',
              `Official ${taskGenderScope === 'female' ? 'Girls (GR)' : 'Boys (CR)'} attendance is already confirmed.`
            );
          }

          const nextEntries = { ...record.entries };
          for (const rawItem of incomingEntries) {
            const studentUid = String(rawItem.studentUid).trim();
            const status = String(rawItem.status).trim() as AttendanceEntryStatus;
            const existing = nextEntries[studentUid];
            if (!existing) {
              throw new ApiError(
                400,
                'INVALID_ROSTER_STUDENT',
                `Student UID "${studentUid}" is not in this section's attendance roster.`
              );
            }
            if (normalizeAttendanceEntryGender(existing.gender) !== taskGenderScope) {
              throw new ApiError(
                403,
                'FORBIDDEN_GENDER_SCOPE',
                taskGenderScope === 'female'
                  ? 'Female Attendance Assistant can only submit attendance for Female students.'
                  : 'Male Attendance Assistant can only submit attendance for Male students.'
              );
            }
            if (existing.status === status) continue;
            const hadMarker = Boolean(existing.markedByUid);
            nextEntries[studentUid] = {
              ...existing,
              status,
              markedByUid: hadMarker ? existing.markedByUid : status === 'unmarked' ? null : caller.uid,
              markedByName: hadMarker
                ? existing.markedByName
                : status === 'unmarked'
                ? null
                : freshTask.assistantName,
              markedByRole: hadMarker
                ? existing.markedByRole
                : status === 'unmarked'
                ? null
                : 'assistant',
              markedAt: hadMarker ? existing.markedAt : status === 'unmarked' ? null : nowIso,
              updatedByUid: caller.uid,
              updatedByName: freshTask.assistantName,
              updatedAt: nowIso,
              revision: (existing.revision || 0) + 1,
            };
          }

          // Never silently convert unmarked students to absent on submission!
          const combinedCounts = computeAttendanceEntryCounts(nextEntries);
          const scopedCounts = computeGenderTrackSummary(nextEntries, taskGenderScope);

          const submittedTask: AttendanceAssistantTaskDoc = {
            ...freshTask,
            status: 'submitted',
            submittedAt: nowIso,
            updatedAt: nowIso,
          };

          const updatedTrack = buildTrackStateFromEntries(nextEntries, taskGenderScope, {
            ...(getTrackState(record, taskGenderScope) || {}),
            workflowStatus: 'awaiting_cr_review',
            currentAssistantStatus: 'submitted',
            submittedByUid: caller.uid,
            submittedByName: freshTask.assistantName,
            submittedAt: nowIso,
          });

          const updatedRecord: DailyAttendanceRecordDoc = {
            ...record,
            entries: nextEntries,
            records: buildBackwardCompatibleRecordsMap(nextEntries, true),
            totalEnrolled: combinedCounts.total,
            presentCount: combinedCounts.present,
            absentCount: combinedCounts.absent,
            lateCount: combinedCounts.late,
            unmarkedCount: combinedCounts.unmarked,
            attendancePercentage: combinedCounts.attendancePercentage,
            [trackKey]: updatedTrack,
            workflowStatus: 'awaiting_cr_review',
            ...(record.currentAssistantTaskId === taskId
              ? { currentAssistantStatus: 'submitted' as const }
              : {}),
            submittedByUid: caller.uid,
            submittedByName: freshTask.assistantName,
            submittedAt: nowIso,
            revision: record.revision + 1,
            updatedAt: nowIso,
          };

          await tx.setDoc('attendanceAssistantTasks', taskId, submittedTask);
          await tx.setDoc('attendanceSessions', record.id, updatedRecord);

          const auditId = generateId('ataud');
          await tx.setDoc('attendanceAudit', auditId, {
            id: auditId,
            attendanceRecordId: record.id,
            attendanceDate: record.attendanceDate,
            classId: record.classId,
            sectionId: record.sectionId,
            actorUid: caller.uid,
            actorName: freshTask.assistantName,
            actorRole: 'assistant',
            operation: 'submitted_to_cr',
            taskId,
            newValue: {
              genderScope: taskGenderScope,
              present: scopedCounts.present,
              absent: scopedCounts.absent,
              late: scopedCounts.late,
              unmarked: scopedCounts.unmarked,
            },
            details: `Assistant ${freshTask.assistantName} (${freshTask.assistantRollNumber}) submitted ${taskGenderScope} attendance for ${record.assignedClass} (${record.attendanceDate}) to ${repLabel} for review. Temporary access ended.`,
            createdAt: nowIso,
          } satisfies AttendanceAuditEventDoc);

          return { alreadySubmitted: false, task: submittedTask, counts: scopedCounts };
        }
      );

      res.json({
        success: true,
        alreadySubmitted: txResult.alreadySubmitted,
        message: `Attendance submitted successfully to your ${repLabel}. Your temporary access has ended.`,
        task: txResult.task,
        counts: txResult.counts,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 9. GET /api/attendance/cr/review (getCRAttendanceReview)
  // ---------------------------------------------------------------------------
  router.get('/cr/review', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const targetDate = String(req.query.date || '').trim() || getKarachiDateString(nowMs);
      const requestedClass = String(req.query.classId || '').trim();

      const crScope = await resolveActiveCRScope(db, caller, profile);
      if (!crScope && !isAdmin) {
        throw new ApiError(403, 'CR_AUTHORIZATION_REQUIRED', 'Active CR or GR authorization required.');
      }

      const assignedClass = crScope?.assignedClass || requestedClass;
      const genderScope: AttendanceGenderScope | 'all' = crScope?.genderScope || 'all';
      if (!assignedClass) {
        throw new ApiError(400, 'SECTION_REQUIRED', 'Assigned section is required.');
      }

      // The dashboard and delegation picker do not render session or share history.
      const todayOnly = req.query.projection === 'today-task';
      const tasksOnly = todayOnly || req.query.projection === 'tasks';
      const classFilter = [{ field: 'classId', value: assignedClass }];
      const taskFilters = todayOnly
        ? [...classFilter, { field: 'attendanceDate', value: targetDate }]
        : classFilter;
      const [sessionsRaw, tasksRaw, sharesRaw] = await Promise.all([
        tasksOnly ? [] : queryDocsWithFallback(db, 'attendanceSessions', classFilter, caller.idToken, 100),
        queryDocsWithFallback(db, 'attendanceAssistantTasks', taskFilters, caller.idToken, 100),
        tasksOnly ? [] : queryDocsWithFallback(db, 'attendanceShareHistory', classFilter, caller.idToken, 100),
      ]);

      const tasks: AttendanceAssistantTaskDoc[] = [];
      for (const t of tasksRaw) {
        const checked = await expireTaskIfNeeded(
          db,
          { ...(t.data as AttendanceAssistantTaskDoc), id: t.id },
          nowMs,
          caller.idToken
        );
        const taskGender: AttendanceGenderScope =
          checked.genderScope === 'female' ? 'female' : 'male';
        if (genderScope !== 'all' && taskGender !== genderScope) continue;
        tasks.push(checked);
      }
      tasks.sort((a, b) => (b.assignedAt || '').localeCompare(a.assignedAt || ''));

      const records = sessionsRaw
        .map((s) => hydrateDailyRecordFromRaw(s.data, s.id))
        .sort((a, b) => (b.attendanceDate || '').localeCompare(a.attendanceDate || ''));

      const awaitingReview = records.filter((r) => {
        if (genderScope === 'male' || genderScope === 'female') {
          return getTrackState(r, genderScope)?.workflowStatus === 'awaiting_cr_review';
        }
        return r.workflowStatus === 'awaiting_cr_review';
      });
      const todayRecordId = getDeterministicDailyAttendanceId(assignedClass, targetDate);
      const todayRecord = records.find((r) => r.id === todayRecordId) || null;
      const activeTodayTask =
        tasks.find(
          (t) =>
            t.attendanceDate === targetDate &&
            isAttendanceAssistantTaskEffectivelyActive(t, nowMs)
        ) || null;

      const shareHistory = sharesRaw
        .map((s) => ({ ...(s.data as AttendanceShareHistoryDoc), id: s.id }))
        .sort((a, b) => (b.initiatedAt || '').localeCompare(a.initiatedAt || ''));

      res.json({
        serverTimeMs: nowMs,
        assignedClass,
        attendanceDate: targetDate,
        genderScope,
        todayRecord,
        activeTodayTask,
        awaitingReview,
        recentTasks: tasks.slice(0, 25),
        shareHistory: shareHistory.slice(0, 25),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 10. POST /api/attendance/cr/confirm (confirmAttendance)
  // ---------------------------------------------------------------------------
  router.post('/cr/confirm', async (req: Request, res: Response) => {
    try {
      const { caller, profile } = await requireAuth(req);
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const body = req.body || {};

      const crScope = await resolveActiveCRScope(db, caller, profile);
      if (!crScope) {
        throw new ApiError(
          403,
          'CR_AUTHORIZATION_REQUIRED',
          'Only an active Class Representative or Girl Representative can officially confirm section attendance.'
        );
      }

      const actorRole: 'cr' | 'gr' = crScope.role;
      const genderScope: AttendanceGenderScope = crScope.genderScope;
      const trackKey = getTrackKeyForGender(genderScope);
      const repTitle = actorRole === 'gr' ? 'GR' : 'CR';

      const attendanceDate = String(body.attendanceDate || '').trim() || getKarachiDateString(nowMs);
      const requestedClass = String(body.classId || '').trim() || crScope.assignedClass;
      if (normalizeAcademicKey(requestedClass) !== normalizeAcademicKey(crScope.assignedClass)) {
        throw new ApiError(
          403,
          'CROSS_SECTION_FORBIDDEN',
          `You can only confirm attendance for your assigned section (${crScope.assignedClass}).`
        );
      }

      const recordId =
        String(body.attendanceRecordId || '').trim() ||
        getDeterministicDailyAttendanceId(crScope.assignedClass, attendanceDate);
      const incomingEntries = Array.isArray(body.entries) ? body.entries : [];
      const unmarkedResolution = String(body.unmarkedResolution || 'require_all_marked').trim();
      const repName = String(
        profile?.name || caller.email || (actorRole === 'gr' ? 'Girl Representative' : 'Class Representative')
      );

      const [cutoffHHmm, scheduleBundle, roster] = await Promise.all([
        loadAttendanceCutoffConfig(db, caller.idToken),
        loadPublishedScheduleAndOverrides(db, crScope.assignedClass, caller.idToken),
        resolveSectionRoster(db, crScope, caller.idToken),
      ]);
      const rosterByUid = new Map(roster.map((m) => [m.studentUid, m]));

      for (const item of incomingEntries) {
        const uid = String(item?.studentUid || '').trim();
        const status = String(item?.status || '').trim() as AttendanceEntryStatus;
        if (!uid || !VALID_ENTRY_STATUSES.has(status)) {
          throw new ApiError(400, 'INVALID_ENTRY', `Invalid student entry in ${repTitle} confirmation payload.`);
        }
        const rm = rosterByUid.get(uid);
        if (rm && normalizeAttendanceEntryGender(rm.gender) !== genderScope) {
          throw new ApiError(
            403,
            'FORBIDDEN_GENDER_SCOPE',
            genderScope === 'female'
              ? 'GR can only confirm attendance for Female students.'
              : 'CR can only confirm attendance for Male students.'
          );
        }
      }

      const confirmedResult = await db.runTransaction(
        caller.idToken,
        async (tx: TeacherInvitationTxContext) => {
          const recRaw = await tx.getDoc('attendanceSessions', recordId);
          let record: DailyAttendanceRecordDoc;

          if (recRaw) {
            record = hydrateDailyRecordFromRaw(recRaw, recordId);
            if (
              normalizeAcademicKey(record.assignedClass || record.classId) !==
              normalizeAcademicKey(crScope.assignedClass)
            ) {
              throw new ApiError(
                403,
                'CROSS_SECTION_FORBIDDEN',
                'This attendance record belongs to another section.'
              );
            }
          } else {
            const evalState = evaluateLiveTimetableAttendanceState({
              schedule: scheduleBundle.schedule,
              overrides: scheduleBundle.overrides,
              existingDailyRecord: null,
              nowMs,
              targetDate: attendanceDate,
              cutoffHHmm,
            });
            const src = evalState.liveSession || evalState.previousPendingSession || null;
            const karachi = getKarachiDateTime(new Date(nowMs));
            record = buildInitialDailyAttendanceRecord({
              recordId,
              assignedClass: crScope.assignedClass,
              academicClassId: crScope.classId,
              className: crScope.className,
              sectionId: crScope.sectionId,
              sectionName: crScope.sectionName,
              academicSession: crScope.academicSession,
              attendanceDate,
              dayOfWeek: WEEKDAY_FULL_NAMES[karachi.weekday] || karachi.weekday,
              cutoffHHmm,
              cutoffAtMs: computeKarachiDayCutoffMs(attendanceDate, cutoffHHmm),
              roster: roster.map((r) => ({
                studentUid: r.studentUid,
                enrollmentId: r.enrollmentId,
                studentName: r.studentName,
                rollNumber: r.rollNumber,
                studentEmail: r.studentEmail,
                gender: normalizeAttendanceEntryGender(r.gender),
              })),
              sourceSession: src,
              actorUid: caller.uid,
              actorName: repName,
              actorEmail: caller.email,
              nowIso,
            });
          }

          if (isTrackFinalized(record, genderScope)) {
            return { alreadyConfirmed: true, record };
          }

          // Merge ONLY this gender track's entries (preserving opposite gender track completely untouched!)
          const nextEntries = { ...record.entries };
          // Ensure all active roster students of this gender exist in nextEntries
          for (const m of roster) {
            if (normalizeAttendanceEntryGender(m.gender) === genderScope && !nextEntries[m.studentUid]) {
              nextEntries[m.studentUid] = {
                studentUid: m.studentUid,
                enrollmentId: m.enrollmentId,
                studentName: m.studentName,
                rollNumber: m.rollNumber,
                studentEmail: m.studentEmail || '',
                gender: genderScope,
                status: 'unmarked',
                markedByUid: null,
                markedByName: null,
                markedByRole: null,
                markedAt: null,
                updatedByUid: null,
                updatedByName: null,
                updatedAt: null,
                revision: 0,
              };
            }
          }

          let crEditedCount = 0;

          for (const item of incomingEntries) {
            const uid = String(item.studentUid).trim();
            const status = String(item.status).trim() as AttendanceEntryStatus;
            const existing = nextEntries[uid] || (rosterByUid.get(uid)
              ? {
                  studentUid: uid,
                  enrollmentId: rosterByUid.get(uid)!.enrollmentId,
                  studentName: rosterByUid.get(uid)!.studentName,
                  rollNumber: rosterByUid.get(uid)!.rollNumber,
                  studentEmail: rosterByUid.get(uid)!.studentEmail || '',
                  gender: normalizeAttendanceEntryGender(rosterByUid.get(uid)!.gender),
                  status: 'unmarked' as AttendanceEntryStatus,
                  markedByUid: null,
                  markedByName: null,
                  markedByRole: null,
                  markedAt: null,
                  updatedByUid: null,
                  updatedByName: null,
                  updatedAt: null,
                  revision: 0,
                }
              : null);
            if (!existing) {
              throw new ApiError(
                400,
                'INVALID_ROSTER_STUDENT',
                `Student UID "${uid}" does not belong to ${crScope.assignedClass}.`
              );
            }
            if (normalizeAttendanceEntryGender(existing.gender) !== genderScope) {
              throw new ApiError(
                403,
                'FORBIDDEN_GENDER_SCOPE',
                genderScope === 'female'
                  ? 'GR can only confirm attendance for Female students.'
                  : 'CR can only confirm attendance for Male students.'
              );
            }
            if (existing.status === status) continue;
            crEditedCount += 1;
            const hadMarker = Boolean(existing.markedByUid);
            nextEntries[uid] = {
              ...existing,
              gender: genderScope,
              status,
              markedByUid: hadMarker ? existing.markedByUid : caller.uid,
              markedByName: hadMarker ? existing.markedByName : repName,
              markedByRole: hadMarker ? existing.markedByRole : actorRole,
              markedAt: hadMarker ? existing.markedAt : nowIso,
              updatedByUid: caller.uid,
              updatedByName: repName,
              updatedAt: nowIso,
              revision: (existing.revision || 0) + 1,
            };
          }

          // Check unmarked students ONLY within this representative's gender scope!
          const scopedEntriesList = Object.values(filterEntriesByGenderScope(nextEntries, genderScope));
          const unmarkedRows = scopedEntriesList.filter((e) => e.status === 'unmarked');
          if (unmarkedRows.length > 0) {
            if (unmarkedResolution !== 'mark_unmarked_absent') {
              throw new ApiError(
                409,
                'UNMARKED_STUDENTS_EXIST',
                `${unmarkedRows.length} ${genderScope === 'female' ? 'female' : 'male'} student(s) are still unmarked. Please mark them or explicitly confirm marking remaining unmarked students as Absent before finalizing.`,
                {
                  unmarkedCount: unmarkedRows.length,
                  unmarkedStudents: sortAttendanceEntries(unmarkedRows).map((u) => ({
                    studentUid: u.studentUid,
                    studentName: u.studentName,
                    rollNumber: u.rollNumber,
                  })),
                }
              );
            }

            for (const row of unmarkedRows) {
              nextEntries[row.studentUid] = {
                ...row,
                gender:
                  genderScope === 'all'
                    ? normalizeAttendanceEntryGender(row.gender)
                    : genderScope,
                status: 'absent',
                markedByUid: caller.uid,
                markedByName: repName,
                markedByRole: actorRole,
                markedAt: nowIso,
                updatedByUid: caller.uid,
                updatedByName: repName,
                updatedAt: nowIso,
                revision: (row.revision || 0) + 1,
              };
            }
          }

          const combinedCounts = computeAttendanceEntryCounts(nextEntries);
          const prevTrack = getTrackState(record, genderScope);
          const confirmedTrack = buildTrackStateFromEntries(nextEntries, genderScope, {
            ...(prevTrack || {}),
            workflowStatus: 'confirmed',
            finalized: true,
            finalizedAt: nowIso,
            confirmedByUid: caller.uid,
            confirmedByName: repName,
            confirmedByEmail: caller.email,
            confirmedAt: nowIso,
            currentAssistantStatus: prevTrack?.currentAssistantTaskId
              ? 'completed'
              : prevTrack?.currentAssistantStatus ?? null,
          });

          const otherGender: AttendanceGenderScope = genderScope === 'female' ? 'male' : 'female';
          const otherTrackKey = getTrackKeyForGender(otherGender);
          const otherTrack = buildTrackStateFromEntries(
            nextEntries,
            otherGender,
            record[otherTrackKey]
          );

          const nextMaleTrack = genderScope === 'male' ? confirmedTrack : otherTrack;
          const nextFemaleTrack = genderScope === 'female' ? confirmedTrack : otherTrack;
          const allTracksFinalized = computeCombinedFinalizedState(nextMaleTrack, nextFemaleTrack);

          const nextOverallWorkflowStatus: DailyAttendanceRecordDoc['workflowStatus'] =
            allTracksFinalized
              ? 'confirmed'
              : otherTrack.workflowStatus === 'awaiting_cr_review'
              ? 'awaiting_cr_review'
              : 'in_progress';

          const finalizedRecord: DailyAttendanceRecordDoc = {
            ...record,
            entries: nextEntries,
            records: buildBackwardCompatibleRecordsMap(nextEntries, true),
            totalEnrolled: combinedCounts.total,
            presentCount: combinedCounts.present,
            absentCount: combinedCounts.absent,
            lateCount: combinedCounts.late,
            unmarkedCount: combinedCounts.unmarked,
            attendancePercentage: combinedCounts.attendancePercentage,
            maleTrack: nextMaleTrack,
            femaleTrack: nextFemaleTrack,
            workflowStatus: nextOverallWorkflowStatus,
            status: allTracksFinalized ? 'done' : 'pending',
            finalized: allTracksFinalized,
            finalizedAt: allTracksFinalized ? nowIso : record.finalizedAt || nowIso,
            confirmedByUid: allTracksFinalized ? caller.uid : record.confirmedByUid || caller.uid,
            confirmedByName: allTracksFinalized ? repName : record.confirmedByName || repName,
            confirmedByEmail: allTracksFinalized ? caller.email : record.confirmedByEmail || caller.email,
            confirmedAt: allTracksFinalized ? nowIso : record.confirmedAt || nowIso,
            currentAssistantStatus:
              prevTrack?.currentAssistantTaskId &&
              record.currentAssistantTaskId === prevTrack.currentAssistantTaskId
                ? 'completed'
                : record.currentAssistantStatus,
            revision: record.revision + 1,
            updatedAt: nowIso,
          };

          // Pre-read active/submitted assistant task BEFORE any transactional writes (required by Firestore Admin SDK)
          const trackTaskId =
            prevTrack?.currentAssistantTaskId ||
            (genderScope === 'male' ? record.currentAssistantTaskId : null);
          const taskRaw = trackTaskId
            ? await tx.getDoc('attendanceAssistantTasks', trackTaskId)
            : null;

          await tx.setDoc('attendanceSessions', recordId, finalizedRecord);

          // Terminate ONLY this gender track's active/submitted assistant task as completed
          if (
            trackTaskId &&
            taskRaw &&
            ['active', 'in_progress', 'submitted'].includes(String(taskRaw.status || ''))
          ) {
            await txPatchDocSafe(tx, 'attendanceAssistantTasks', trackTaskId, {
              status: 'completed',
              completedAt: nowIso,
              updatedAt: nowIso,
            });
          }

          const auditId = generateId('ataud');
          await tx.setDoc('attendanceAudit', auditId, {
            id: auditId,
            attendanceRecordId: recordId,
            attendanceDate: finalizedRecord.attendanceDate,
            classId: finalizedRecord.classId,
            sectionId: finalizedRecord.sectionId,
            actorUid: caller.uid,
            actorName: repName,
            actorRole,
            operation: 'cr_confirmed',
            taskId: trackTaskId,
            newValue: {
              genderScope,
              present: confirmedTrack.presentCount,
              absent: confirmedTrack.absentCount,
              late: confirmedTrack.lateCount,
              unmarkedResolvedAsAbsent: unmarkedRows.length,
              crEditedCount,
              allTracksFinalized,
            },
            details: `${repTitle} ${repName} officially confirmed ${genderScope} daily attendance for ${finalizedRecord.assignedClass} (${finalizedRecord.attendanceDate}). Present: ${confirmedTrack.presentCount}, Absent: ${confirmedTrack.absentCount}, Rate: ${confirmedTrack.attendancePercentage}%.`,
            createdAt: nowIso,
          } satisfies AttendanceAuditEventDoc);

          return { alreadyConfirmed: false, record: finalizedRecord };
        }
      );

      if (!confirmedResult.alreadyConfirmed) {
        const scopedEntries = Object.values(confirmedResult.record.entries || {}).filter(
          (entry: DailyAttendanceEntry) =>
            Boolean(entry.studentUid) &&
            normalizeAttendanceEntryGender(entry.gender) === genderScope &&
            (entry.status === 'present' || entry.status === 'absent' || entry.status === 'late')
        );

        const byStatus: Record<'present' | 'absent' | 'late', DailyAttendanceEntry[]> = {
          present: [],
          absent: [],
          late: [],
        };
        for (const entry of scopedEntries) {
          if (entry.status === 'present' || entry.status === 'absent' || entry.status === 'late') {
            byStatus[entry.status].push(entry);
          }
        }

        void Promise.all(
          (['present', 'absent', 'late'] as const)
            .filter((status) => byStatus[status].length > 0)
            .map((status) => {
              const notif = formatAttendanceConfirmedMinimalPayload({
                assignedClass: confirmedResult.record.assignedClass,
                attendanceDate: confirmedResult.record.attendanceDate,
                status,
              });
              return fanOutNotificationsAndPush({
                db,
                idToken: caller.idToken,
                docIdPrefix: `att_conf_${recordId}_${genderScope}_${status}`,
                recipients: byStatus[status].map((entry) => ({
                  uid: entry.studentUid,
                  email: entry.studentEmail || '',
                  role: 'student',
                })),
                category: 'attendance',
                eventType: 'attendance_confirmed',
                title: notif.title,
                body: notif.body,
                url: notif.url,
                eventId: `att_conf_${recordId}_${genderScope}`,
                nowMs,
                actionTab: 'progress',
                classId: confirmedResult.record.classId || null,
                sectionId: confirmedResult.record.sectionId || null,
                assignedClass: confirmedResult.record.assignedClass || null,
                excludeUid: caller.uid,
                extraFields: {
                  attendanceDate: confirmedResult.record.attendanceDate,
                  genderScope,
                  attendanceStatus: status,
                },
              });
            })
        ).catch(() => {});
      }

      res.json({
        success: true,
        alreadyConfirmed: confirmedResult.alreadyConfirmed,
        genderScope,
        dailyRecord: confirmedResult.record,
        counts: computeGenderTrackSummary(confirmedResult.record.entries, genderScope),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 11. GET /api/attendance/previous-pending (getPreviousClassAttendance)
  // ---------------------------------------------------------------------------
  router.get('/previous-pending', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const targetDate = String(req.query.date || '').trim() || getKarachiDateString(nowMs);
      const crScope = await resolveActiveCRScope(db, caller, profile);

      let assignedClass = crScope?.assignedClass || String(req.query.classId || '').trim();
      let activeTask: AttendanceAssistantTaskDoc | null = null;

      if (!assignedClass && !isAdmin) {
        const myTasks = await queryDocsWithFallback(
          db,
          'attendanceAssistantTasks',
          [{ field: 'assistantUid', value: caller.uid }],
          caller.idToken,
          20
        );
        for (const t of myTasks) {
          const checked = await expireTaskIfNeeded(
            db,
            { ...(t.data as AttendanceAssistantTaskDoc), id: t.id },
            nowMs,
            caller.idToken
          );
          if (isAttendanceAssistantTaskEffectivelyActive(checked, nowMs)) {
            activeTask = checked;
            assignedClass = checked.assignedClass || checked.classId;
            break;
          }
        }
      }

      if (!assignedClass) {
        res.json({ serverTimeMs: nowMs, pendingItems: [] });
        return;
      }

      const recordId = getDeterministicDailyAttendanceId(assignedClass, targetDate);
      const [cutoffHHmm, scheduleBundle, existingRaw] = await Promise.all([
        loadAttendanceCutoffConfig(db, caller.idToken),
        loadPublishedScheduleAndOverrides(db, assignedClass, caller.idToken),
        db.getDoc('attendanceSessions', recordId, caller.idToken).catch(() => null),
      ]);
      const existingRecord = existingRaw ? hydrateDailyRecordFromRaw(existingRaw, recordId) : null;

      const evalState = evaluateLiveTimetableAttendanceState({
        schedule: scheduleBundle.schedule,
        overrides: scheduleBundle.overrides,
        existingDailyRecord: existingRecord,
        nowMs,
        targetDate,
        cutoffHHmm,
      });

      const pendingItems =
        evalState.mode === 'previous_class_pending' && evalState.previousPendingSession
          ? [
              {
                attendanceRecordId: recordId,
                attendanceDate: targetDate,
                assignedClass,
                scheduledSession: evalState.previousPendingSession,
                workflowStatus: existingRecord?.workflowStatus || 'draft',
                counts: existingRecord ? computeAttendanceEntryCounts(existingRecord.entries) : null,
                cutoffTimeKarachi: evalState.cutoffHHmm,
                cutoffAtMs: evalState.cutoffAtMs,
                activeTaskId: activeTask?.id || existingRecord?.currentAssistantTaskId || null,
                label: 'Fill Previous Class Attendance',
              },
            ]
          : [];

      res.json({
        serverTimeMs: nowMs,
        mode: evalState.mode,
        pendingItems,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 12. POST /api/attendance/share/resolve-target (resolveScheduledTeacherShareTarget)
  // ---------------------------------------------------------------------------
  router.post('/share/resolve-target', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const body = req.body || {};

      const attendanceRecordId = String(body.attendanceRecordId || '').trim();
      const taskId = body.taskId ? String(body.taskId).trim() : '';
      const requestedScheduledSessionId = body.scheduledSessionId
        ? String(body.scheduledSessionId).trim()
        : null;

      if (!attendanceRecordId) {
        throw new ApiError(400, 'RECORD_ID_REQUIRED', 'Attendance record ID is required.');
      }

      const recRaw = await db
        .getDoc('attendanceSessions', attendanceRecordId, caller.idToken)
        .catch(() => null);
      if (!recRaw) {
        throw new ApiError(404, 'ATTENDANCE_RECORD_NOT_FOUND', 'Attendance record not found.');
      }
      const record = hydrateDailyRecordFromRaw(recRaw, attendanceRecordId);

      // Verify caller is authorized to resolve this teacher's WhatsApp contact
      const crScope = await resolveActiveCRScope(db, caller, profile);
      const isAuthorizedCR =
        crScope &&
        scopesMatchSection(crScope, {
          sectionId: record.sectionId,
          assignedClass: record.assignedClass || record.classId,
        });

      let actorRole: AttendanceActorRole = 'cr';
      let shareGenderScope: AttendanceGenderScope | 'all' = 'all';
      let actorName = String(profile?.name || caller.email || 'Class Representative');

      if (isAuthorizedCR && crScope) {
        actorRole = crScope.role;
        shareGenderScope = crScope.genderScope;
        actorName = String(
          profile?.name ||
            caller.email ||
            (crScope.role === 'gr' ? 'Girl Representative' : 'Class Representative')
        );
      } else if (isAdmin) {
        actorRole = 'master_admin';
        shareGenderScope = 'all';
      } else {
        // Must be active assistant (or assistant who submitted this same record today)
        const lookupTaskId = taskId || record.currentAssistantTaskId || '';
        const taskRaw = lookupTaskId
          ? await db
              .getDoc('attendanceAssistantTasks', lookupTaskId, caller.idToken)
              .catch(() => null)
          : null;
        if (!taskRaw) {
          throw new ApiError(
            403,
            'FORBIDDEN_SHARE_TARGET',
            'You are not authorized to resolve the teacher WhatsApp contact for this attendance record.'
          );
        }
        const task = await expireTaskIfNeeded(
          db,
          { ...(taskRaw as AttendanceAssistantTaskDoc), id: lookupTaskId },
          nowMs,
          caller.idToken
        );
        const isAllowedAssistant =
          task.assistantUid === caller.uid &&
          task.attendanceRecordId === attendanceRecordId &&
          (isAttendanceAssistantTaskEffectivelyActive(task, nowMs) ||
            (task.status === 'submitted' && nowMs <= task.expiresAtMs));
        if (!isAllowedAssistant) {
          throw new ApiError(
            403,
            'FORBIDDEN_SHARE_TARGET',
            'Only an active assigned attendance assistant or the section CR/GR can resolve the scheduled teacher WhatsApp contact.'
          );
        }
        actorRole = 'assistant';
        shareGenderScope = task.genderScope === 'female' ? 'female' : 'male';
        actorName = task.assistantName || actorName;
      }

      // Load timetable to verify schedule integrity & prevent sharing on conflicting/outdated sessions
      const [cutoffHHmm, scheduleBundle] = await Promise.all([
        loadAttendanceCutoffConfig(db, caller.idToken),
        loadPublishedScheduleAndOverrides(db, record.assignedClass || record.classId, caller.idToken),
      ]);

      const evalState = evaluateLiveTimetableAttendanceState({
        schedule: scheduleBundle.schedule,
        overrides: scheduleBundle.overrides,
        existingDailyRecord: record,
        nowMs,
        targetDate: record.attendanceDate,
        cutoffHHmm,
      });

      if (evalState.mode === 'schedule_conflict') {
        throw new ApiError(
          409,
          'SCHEDULE_CONFLICT',
          'Schedule conflict detected: multiple overlapping classes are scheduled at this time. WhatsApp sharing is disabled to prevent sending attendance to the wrong teacher.'
        );
      }

      // Resolve the exact scheduled session strictly from published timetable (never arbitrary client teacher info)
      let scheduledSession: ResolvedScheduledSessionInfo | null = null;
      if (requestedScheduledSessionId) {
        scheduledSession =
          evalState.allDaySessions.find(
            (s) => s.scheduledSessionId === requestedScheduledSessionId && s.status !== 'cancelled'
          ) || null;
        if (!scheduledSession) {
          throw new ApiError(
            400,
            'INVALID_SCHEDULED_SESSION',
            'The requested scheduled session is not an active published session for this section and date.'
          );
        }
      } else {
        scheduledSession =
          (record.sourceScheduledSessionId
            ? evalState.allDaySessions.find(
                (s) =>
                  s.scheduledSessionId === record.sourceScheduledSessionId &&
                  s.status !== 'cancelled'
              )
            : null) ||
          evalState.liveSession ||
          evalState.previousPendingSession ||
          evalState.allDaySessions.find((s) => s.status !== 'cancelled') ||
          null;
      }

      const contact = await resolveAuthoritativeTeacherContact({
        db,
        idToken: caller.idToken,
        sectionScope: {
          assignedClass: record.assignedClass || record.classId,
          sectionId: record.sectionId,
        },
        scheduledSession,
        record,
      });

      const scopedForMsg = filterEntriesByGenderScope(record.entries, shareGenderScope);
      const counts = computeAttendanceEntryCounts(scopedForMsg);
      const isConfirmedByCR = isTrackFinalized(record, shareGenderScope);
      const markedByRoleLabel =
        actorRole === 'assistant'
          ? shareGenderScope === 'female'
            ? 'Girls Attendance Assistant'
            : 'Boys Attendance Assistant'
          : actorRole === 'gr'
          ? 'Girl Representative (GR)'
          : actorRole === 'cr'
          ? 'Class Representative (CR)'
          : 'Master Admin';

      const whatsappMessage = buildTeacherWhatsAppMessage({
        teacherName: contact.teacherName,
        subjectName: contact.subjectName || record.sourceSubjectName || 'Scheduled Class',
        subjectCode: contact.subjectCode || record.sourceSubjectCode,
        className: record.className || record.assignedClass,
        sectionName: record.sectionName || null,
        attendanceDate: record.attendanceDate,
        displayDate: record.displayDate,
        scheduledTime: scheduledSession?.displayTime || record.sourceDisplayTime,
        presentCount: counts.present,
        absentCount: counts.absent,
        lateCount: counts.late,
        unmarkedCount: counts.unmarked,
        totalEnrolled: counts.total,
        markedByName: actorName,
        markedByRoleLabel,
        isConfirmedByCR,
      });

      res.json({
        available: contact.available,
        unavailableReason: contact.unavailableReason || null,
        teacherUid: contact.teacherUid,
        teacherName: contact.teacherName,
        teacherAssignmentId: contact.teacherAssignmentId,
        subjectId: contact.subjectId,
        subjectName: contact.subjectName,
        subjectCode: contact.subjectCode,
        scheduledSessionId: scheduledSession?.scheduledSessionId || record.sourceScheduledSessionId,
        scheduledTime: scheduledSession?.displayTime || record.sourceDisplayTime,
        normalizedE164: contact.available ? contact.normalizedE164 : '',
        waDigits: contact.available ? contact.waDigits : '',
        isConfirmedByCR,
        whatsappMessage,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 13. POST /api/attendance/share/prepare (prepareAttendanceShare)
  // Path B (Assistant -> Teacher Directly) preserves attendance for CR review
  // and NEVER bypasses CR confirmation.
  // ---------------------------------------------------------------------------
  router.post('/share/prepare', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const body = req.body || {};

      const attendanceRecordId = String(body.attendanceRecordId || '').trim();
      const taskId = body.taskId ? String(body.taskId).trim() : '';
      const method = String(body.method || 'wa_link').trim() as AttendanceShareMethod;
      const scheduledSessionId = body.scheduledSessionId
        ? String(body.scheduledSessionId).trim()
        : null;
      const teacherUid = String(body.teacherUid || '').trim();
      const teacherName = String(body.teacherName || '').trim();
      const subjectName = body.subjectName ? String(body.subjectName).trim() : null;
      const messagePreview = String(body.messagePreview || '').slice(0, 600);
      const incomingEntries = Array.isArray(body.entries) ? body.entries : [];

      if (!attendanceRecordId) {
        throw new ApiError(400, 'RECORD_ID_REQUIRED', 'Attendance record ID is required.');
      }
      if (!VALID_SHARE_METHODS.has(method)) {
        throw new ApiError(400, 'INVALID_SHARE_METHOD', 'Invalid share method.');
      }

      const recRaw = await db
        .getDoc('attendanceSessions', attendanceRecordId, caller.idToken)
        .catch(() => null);
      if (!recRaw) {
        throw new ApiError(404, 'ATTENDANCE_RECORD_NOT_FOUND', 'Attendance record not found.');
      }
      const record = hydrateDailyRecordFromRaw(recRaw, attendanceRecordId);

      const crScope = await resolveActiveCRScope(db, caller, profile);
      const isAuthorizedCR =
        crScope &&
        scopesMatchSection(crScope, {
          sectionId: record.sectionId,
          assignedClass: record.assignedClass || record.classId,
        });

      let actorRole: AttendanceActorRole = 'cr';
      let shareGenderScope: AttendanceGenderScope | 'all' = 'all';
      let actorName = String(profile?.name || caller.email || 'Class Representative');
      let assistantTask: AttendanceAssistantTaskDoc | null = null;

      if (isAuthorizedCR && crScope) {
        actorRole = crScope.role;
        shareGenderScope = crScope.genderScope;
      } else if (isAdmin) {
        actorRole = 'master_admin';
        shareGenderScope = 'all';
      } else {
        const lookupTaskId =
          taskId ||
          record.maleTrack?.currentAssistantTaskId ||
          record.femaleTrack?.currentAssistantTaskId ||
          record.currentAssistantTaskId ||
          '';
        const taskRaw = lookupTaskId
          ? await db
              .getDoc('attendanceAssistantTasks', lookupTaskId, caller.idToken)
              .catch(() => null)
          : null;
        if (!taskRaw) {
          throw new ApiError(403, 'FORBIDDEN_SHARE', 'Not authorized to share this attendance record.');
        }
        const checked = await expireTaskIfNeeded(
          db,
          { ...(taskRaw as AttendanceAssistantTaskDoc), id: lookupTaskId },
          nowMs,
          caller.idToken
        );
        const allowed =
          checked.assistantUid === caller.uid &&
          checked.attendanceRecordId === attendanceRecordId &&
          (isAttendanceAssistantTaskEffectivelyActive(checked, nowMs) ||
            (checked.status === 'submitted' && nowMs <= checked.expiresAtMs));
        if (!allowed) {
          throw new ApiError(403, 'FORBIDDEN_SHARE', 'Temporary assistant access is no longer active.');
        }
        actorRole = 'assistant';
        shareGenderScope = checked.genderScope === 'female' ? 'female' : 'male';
        actorName = checked.assistantName || actorName;
        assistantTask = checked;
      }

      // Validate any final entries if assistant is doing Path B direct share
      if (actorRole === 'assistant') {
        for (const item of incomingEntries) {
          const uid = String(item?.studentUid || '').trim();
          const status = String(item?.status || '').trim() as AttendanceEntryStatus;
          if (!uid || !VALID_ENTRY_STATUSES.has(status)) {
            throw new ApiError(400, 'INVALID_ENTRY', 'Invalid entry in share payload.');
          }
          const existingEntry = record.entries[uid];
          if (
            existingEntry &&
            shareGenderScope !== 'all' &&
            normalizeAttendanceEntryGender(existingEntry.gender) !== shareGenderScope
          ) {
            throw new ApiError(
              403,
              'FORBIDDEN_GENDER_SCOPE',
              'Temporary assistant cannot modify entries outside their assigned gender scope.'
            );
          }
        }
      }

      const shareId = generateId('attshare');
      const result = await db.runTransaction(
        caller.idToken,
        async (tx: TeacherInvitationTxContext) => {
          const freshRecRaw = await tx.getDoc('attendanceSessions', attendanceRecordId);
          if (!freshRecRaw) {
            throw new ApiError(404, 'ATTENDANCE_RECORD_NOT_FOUND', 'Attendance record not found.');
          }
          const freshRec = hydrateDailyRecordFromRaw(freshRecRaw, attendanceRecordId);
          const trackConfirmed =
            shareGenderScope === 'all'
              ? Boolean(freshRec.workflowStatus === 'confirmed' || freshRec.finalized)
              : isTrackFinalized(freshRec, shareGenderScope);

          const nextEntries = { ...freshRec.entries };
          if (actorRole === 'assistant' && incomingEntries.length > 0 && !trackConfirmed) {
            for (const item of incomingEntries) {
              const uid = String(item.studentUid).trim();
              const status = String(item.status).trim() as AttendanceEntryStatus;
              const existing = nextEntries[uid];
              if (!existing || existing.status === status) continue;
              if (
                shareGenderScope !== 'all' &&
                normalizeAttendanceEntryGender(existing.gender) !== shareGenderScope
              ) {
                continue;
              }
              const hadMarker = Boolean(existing.markedByUid);
              nextEntries[uid] = {
                ...existing,
                status,
                markedByUid: hadMarker ? existing.markedByUid : caller.uid,
                markedByName: hadMarker ? existing.markedByName : actorName,
                markedByRole: hadMarker ? existing.markedByRole : 'assistant',
                markedAt: hadMarker ? existing.markedAt : nowIso,
                updatedByUid: caller.uid,
                updatedByName: actorName,
                updatedAt: nowIso,
                revision: (existing.revision || 0) + 1,
              };
            }
          }

          const counts = computeAttendanceEntryCounts(nextEntries);
          const activeGender: AttendanceGenderScope =
            shareGenderScope === 'female' ? 'female' : 'male';
          const prevActiveTrack = getTrackState(freshRec, activeGender);
          const activeTrackConfirmed =
            shareGenderScope === 'all'
              ? trackConfirmed
              : isTrackFinalized(freshRec, activeGender);

          // Path B invariant: Assistant direct share MUST preserve/submit this track as awaiting_cr_review
          // and NEVER mark official attendance confirmed!
          const nextActiveTrack =
            shareGenderScope === 'all'
              ? prevActiveTrack
              : buildTrackStateFromEntries(nextEntries, activeGender, {
                  ...(prevActiveTrack || {}),
                  workflowStatus: activeTrackConfirmed
                    ? 'confirmed'
                    : actorRole === 'assistant'
                    ? 'awaiting_cr_review'
                    : prevActiveTrack?.workflowStatus,
                  finalized: activeTrackConfirmed,
                  submittedByUid:
                    actorRole === 'assistant'
                      ? prevActiveTrack?.submittedByUid || caller.uid
                      : prevActiveTrack?.submittedByUid ?? null,
                  submittedByName:
                    actorRole === 'assistant'
                      ? prevActiveTrack?.submittedByName || actorName
                      : prevActiveTrack?.submittedByName ?? null,
                  submittedAt:
                    actorRole === 'assistant'
                      ? prevActiveTrack?.submittedAt || nowIso
                      : prevActiveTrack?.submittedAt ?? null,
                });

          const otherGender: AttendanceGenderScope = activeGender === 'female' ? 'male' : 'female';
          const nextOtherTrack =
            shareGenderScope === 'all'
              ? getTrackState(freshRec, otherGender)
              : buildTrackStateFromEntries(
                  nextEntries,
                  otherGender,
                  getTrackState(freshRec, otherGender)
                );

          const nextMaleTrack =
            shareGenderScope === 'all'
              ? freshRec.maleTrack
              : activeGender === 'male'
              ? nextActiveTrack
              : nextOtherTrack;
          const nextFemaleTrack =
            shareGenderScope === 'all'
              ? freshRec.femaleTrack
              : activeGender === 'female'
              ? nextActiveTrack
              : nextOtherTrack;

          const allTracksFinalized =
            shareGenderScope === 'all'
              ? Boolean(freshRec.workflowStatus === 'confirmed' || freshRec.finalized)
              : computeCombinedFinalizedState(
                  nextMaleTrack ||
                    buildTrackStateFromEntries(nextEntries, 'male', getTrackState(freshRec, 'male')),
                  nextFemaleTrack ||
                    buildTrackStateFromEntries(
                      nextEntries,
                      'female',
                      getTrackState(freshRec, 'female')
                    )
                );

          const nextWorkflowStatus: DailyAttendanceRecordDoc['workflowStatus'] =
            allTracksFinalized
              ? 'confirmed'
              : actorRole === 'assistant' ||
                nextMaleTrack?.workflowStatus === 'awaiting_cr_review' ||
                nextFemaleTrack?.workflowStatus === 'awaiting_cr_review'
              ? 'awaiting_cr_review'
              : freshRec.workflowStatus;

          const updatedRec: DailyAttendanceRecordDoc = {
            ...freshRec,
            entries: nextEntries,
            records: buildBackwardCompatibleRecordsMap(nextEntries, !allTracksFinalized),
            totalEnrolled: counts.total,
            presentCount: counts.present,
            absentCount: counts.absent,
            lateCount: counts.late,
            unmarkedCount: counts.unmarked,
            attendancePercentage: counts.attendancePercentage,
            maleTrack: nextMaleTrack ?? freshRec.maleTrack,
            femaleTrack: nextFemaleTrack ?? freshRec.femaleTrack,
            workflowStatus: nextWorkflowStatus,
            finalized: allTracksFinalized, // Never bypassed by assistant!
            status: allTracksFinalized ? 'done' : 'pending',
            submittedByUid:
              actorRole === 'assistant' ? freshRec.submittedByUid || caller.uid : freshRec.submittedByUid,
            submittedByName:
              actorRole === 'assistant' ? freshRec.submittedByName || actorName : freshRec.submittedByName,
            submittedAt:
              actorRole === 'assistant' ? freshRec.submittedAt || nowIso : freshRec.submittedAt,
            shareStatus: 'share_prepared',
            lastSharedAt: nowIso,
            lastSharedByUid: caller.uid,
            lastSharedByName: actorName,
            lastSharedByRole: actorRole,
            lastSharedTeacherUid: teacherUid || freshRec.sourceTeacherUid,
            lastSharedTeacherName: teacherName || freshRec.sourceTeacherName,
            revision: freshRec.revision + 1,
            updatedAt: nowIso,
          };

          const isConfirmedByCR = trackConfirmed;

          const shareRecord: AttendanceShareHistoryDoc = {
            id: shareId,
            attendanceRecordId,
            attendanceDate: freshRec.attendanceDate,
            classId: freshRec.classId,
            sectionId: freshRec.sectionId,
            scheduledSessionId: scheduledSessionId || freshRec.sourceScheduledSessionId,
            subjectName: subjectName || freshRec.sourceSubjectName,
            teacherUid: teacherUid || freshRec.sourceTeacherUid || 'unknown',
            teacherName: teacherName || freshRec.sourceTeacherName || 'Scheduled Teacher',
            sharingActorUid: caller.uid,
            sharingActorName: actorName,
            sharingActorRole: actorRole,
            shareStatus: 'share_prepared',
            method,
            reportConfirmationState: isConfirmedByCR
              ? 'confirmed_by_cr'
              : 'awaiting_cr_confirmation',
            messagePreview,
            initiatedAt: nowIso,
            whatsappOpenedAt: null,
            confirmedSentAt: null,
            failureReason: null,
            updatedAt: nowIso,
          };

          await tx.setDoc('attendanceSessions', attendanceRecordId, updatedRec);
          await tx.setDoc('attendanceShareHistory', shareId, shareRecord);

          const auditId = generateId('ataud');
          await tx.setDoc('attendanceAudit', auditId, {
            id: auditId,
            attendanceRecordId,
            attendanceDate: freshRec.attendanceDate,
            classId: freshRec.classId,
            sectionId: freshRec.sectionId,
            actorUid: caller.uid,
            actorName,
            actorRole,
            operation: 'direct_teacher_share_initiated',
            taskId: assistantTask?.id || null,
            newValue: {
              shareId,
              teacherName: shareRecord.teacherName,
              method,
              reportConfirmationState: shareRecord.reportConfirmationState,
            },
            details: `${actorName} (${actorRole}) prepared WhatsApp attendance report share for ${shareRecord.teacherName}. Confirmation state: ${shareRecord.reportConfirmationState}.`,
            createdAt: nowIso,
          } satisfies AttendanceAuditEventDoc);

          return { shareRecord, dailyRecord: updatedRec };
        }
      );

      res.status(201).json({
        success: true,
        shareRecord: result.shareRecord,
        workflowStatus: result.dailyRecord.workflowStatus,
        finalized: result.dailyRecord.finalized,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 14. POST /api/attendance/share/status (recordAttendanceShareStatus)
  // ---------------------------------------------------------------------------
  router.post('/share/status', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const body = req.body || {};

      const shareId = String(body.shareId || '').trim();
      const shareStatus = String(body.shareStatus || '').trim() as AttendanceShareStatus;
      const method = body.method ? (String(body.method).trim() as AttendanceShareMethod) : undefined;
      const failureReason = body.failureReason ? String(body.failureReason).trim() : null;

      if (!shareId) {
        throw new ApiError(400, 'SHARE_ID_REQUIRED', 'Share record ID is required.');
      }
      if (!VALID_SHARE_STATUSES.has(shareStatus)) {
        throw new ApiError(400, 'INVALID_SHARE_STATUS', 'Invalid share status value.');
      }

      const shareRaw = await db
        .getDoc('attendanceShareHistory', shareId, caller.idToken)
        .catch(() => null);
      if (!shareRaw) {
        throw new ApiError(404, 'SHARE_NOT_FOUND', 'Attendance share history record not found.');
      }
      const existingShare = { ...(shareRaw as AttendanceShareHistoryDoc), id: shareId };

      const crScope = await resolveActiveCRScope(db, caller, profile);
      const isSectionCR =
        crScope &&
        scopesMatchSection(crScope, {
          sectionId: existingShare.sectionId,
          assignedClass: existingShare.classId,
        });

      if (existingShare.sharingActorUid !== caller.uid && !isSectionCR && !isAdmin) {
        throw new ApiError(403, 'FORBIDDEN', 'You are not authorized to update this share record.');
      }

      const updatedShare: AttendanceShareHistoryDoc = {
        ...existingShare,
        shareStatus,
        method: method && VALID_SHARE_METHODS.has(method) ? method : existingShare.method,
        whatsappOpenedAt:
          shareStatus === 'whatsapp_opened'
            ? existingShare.whatsappOpenedAt || nowIso
            : existingShare.whatsappOpenedAt,
        confirmedSentAt:
          shareStatus === 'user_confirmed_sent' ? nowIso : existingShare.confirmedSentAt,
        failureReason: shareStatus === 'share_failed' ? failureReason : existingShare.failureReason,
        updatedAt: nowIso,
      };

      await db.runTransaction(caller.idToken, async (tx: TeacherInvitationTxContext) => {
        await tx.setDoc('attendanceShareHistory', shareId, updatedShare);
        await txPatchDocSafe(tx, 'attendanceSessions', existingShare.attendanceRecordId, {
          shareStatus,
          lastSharedAt: nowIso,
          updatedAt: nowIso,
        });

        const auditId = generateId('ataud');
        await tx.setDoc('attendanceAudit', auditId, {
          id: auditId,
          attendanceRecordId: existingShare.attendanceRecordId,
          attendanceDate: existingShare.attendanceDate,
          classId: existingShare.classId,
          sectionId: existingShare.sectionId,
          actorUid: caller.uid,
          actorName: String(profile?.name || caller.email || existingShare.sharingActorName),
          actorRole: existingShare.sharingActorRole,
          operation: 'share_status_updated',
          previousValue: { shareStatus: existingShare.shareStatus },
          newValue: { shareStatus, method: updatedShare.method },
          details: `Share status updated from ${existingShare.shareStatus} to ${shareStatus}.`,
          createdAt: nowIso,
        } satisfies AttendanceAuditEventDoc);
      });

      res.json({ success: true, shareRecord: updatedShare });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 15. POST /api/attendance/tasks/expire (expireAttendanceTasks)
  // ---------------------------------------------------------------------------
  router.post('/tasks/expire', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const nowMs = getNowMs();
      const crScope = await resolveActiveCRScope(db, caller, profile);

      if (!crScope && !isAdmin) {
        throw new ApiError(403, 'FORBIDDEN', 'Only active CRs or Master Admin can trigger task expiration.');
      }

      const rawTasks = crScope
        ? await queryDocsWithFallback(
            db,
            'attendanceAssistantTasks',
            [{ field: 'classId', value: crScope.assignedClass }],
            caller.idToken,
            200
          )
        : await db.listDocs('attendanceAssistantTasks', caller.idToken, 500).catch(() => []);

      let expiredCount = 0;
      const expiredTaskIds: string[] = [];

      for (const row of rawTasks) {
        const task = { ...(row.data as AttendanceAssistantTaskDoc), id: row.id };
        if (
          (task.status === 'active' || task.status === 'in_progress') &&
          typeof task.expiresAtMs === 'number' &&
          nowMs > task.expiresAtMs
        ) {
          await expireTaskIfNeeded(db, task, nowMs, caller.idToken);
          expiredCount += 1;
          expiredTaskIds.push(task.id);
        }
      }

      res.json({
        success: true,
        serverTimeMs: nowMs,
        expiredCount,
        expiredTaskIds,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---------------------------------------------------------------------------
  // 16. GET /api/attendance/history (getAttendanceHistory)
  // ---------------------------------------------------------------------------
  router.get('/history', async (req: Request, res: Response) => {
    try {
      const { caller, profile, isAdmin } = await requireAuth(req);
      const crScope = await resolveActiveCRScope(db, caller, profile);
      const requestedClass = String(req.query.classId || '').trim();

      if (!crScope && !isAdmin) {
        throw new ApiError(
          403,
          'FORBIDDEN',
          'Only active CRs or Master Admin can inspect full attendance delegation & audit history.'
        );
      }

      const assignedClass = crScope?.assignedClass || requestedClass;
      if (!assignedClass) {
        throw new ApiError(400, 'SECTION_REQUIRED', 'Class/section is required.');
      }

      const [tasksRaw, sharesRaw, auditsRaw] = await Promise.all([
        queryDocsWithFallback(
          db,
          'attendanceAssistantTasks',
          [{ field: 'classId', value: assignedClass }],
          caller.idToken,
          100
        ),
        queryDocsWithFallback(
          db,
          'attendanceShareHistory',
          [{ field: 'classId', value: assignedClass }],
          caller.idToken,
          100
        ),
        queryDocsWithFallback(
          db,
          'attendanceAudit',
          [{ field: 'classId', value: assignedClass }],
          caller.idToken,
          100
        ),
      ]);

      res.json({
        assignedClass,
        tasks: tasksRaw
          .map((d) => ({ ...(d.data as AttendanceAssistantTaskDoc), id: d.id }))
          .sort((a, b) => (b.assignedAt || '').localeCompare(a.assignedAt || '')),
        shareHistory: sharesRaw
          .map((d) => ({ ...(d.data as AttendanceShareHistoryDoc), id: d.id }))
          .sort((a, b) => (b.initiatedAt || '').localeCompare(a.initiatedAt || '')),
        auditEvents: auditsRaw
          .map((d) => ({ ...(d.data as AttendanceAuditEventDoc), id: d.id }))
          .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
