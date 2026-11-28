/**
 * Authoritative Server-Side Recipient Resolution Engine for AWKUM ClassHub (Phase 2)
 *
 * Security & Reliability Guarantees:
 * - NEVER trusts cached role, classId, sectionId, isCR, or isGR metadata inside `pushSubscriptions`.
 * - Derives eligible recipient UIDs exclusively from authoritative Firestore collections:
 *   `users`, `admins`, `crAssignments`, `grAssignments`, `teacherAssignments`,
 *   `subjectTeacherAssignments`, `studentEnrollments`, `sections`, and `academicClasses`.
 * - Validates active account and role statuses at dispatch time (revoked CR/GR/Teachers,
 *   suspended/deleted/inactive/pending accounts, and transferred students are excluded).
 * - Enforces BOTH `classId` AND `sectionId` matching for section-scoped announcements and
 *   FAILS CLOSED whenever a required sectionId or classId is missing or mismatched.
 * - Paginates Firestore reads completely (never truncating at 500 or 1000 documents) and chunks
 *   `pushSubscriptions` UID lookups into batches of 30 (`FIRESTORE_IN_QUERY_CHUNK_SIZE`).
 * - Deduplicates eligible recipients by UID while resolving ALL valid subscribed devices per UID.
 * - Never logs or returns push endpoints, `p256dh`, or `auth` keys.
 */

import type { PushDbAdapter, PushVerifiedCaller } from './pushNotificationHandler';
import type { PwaNotificationCategory } from '../lib/pwaNotificationService';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';
import {
  normalizeStudentGender,
  type AnnouncementGenderTarget,
  type PwaNotificationPreferences,
} from '../data/adminData';

export const FIRESTORE_IN_QUERY_CHUNK_SIZE = 30;
export const UNBOUNDED_PAGINATION_LIMIT = Number.MAX_SAFE_INTEGER;

const INACTIVE_ACCOUNT_STATUSES = new Set([
  'suspended',
  'deleted',
  'inactive',
  'pending',
  'revoked',
  'rejected',
  'disabled',
  'archived',
  'registration_pending_verification',
]);

const INACTIVE_ROLE_STATUSES = new Set([
  'revoked',
  'suspended',
  'inactive',
  'pending',
  'removed',
  'deleted',
  'archived',
  'transferred',
  'withdrawn',
  'rejected',
  'registration_pending_verification',
]);

export type AuthoritativeSenderRole = 'admin' | 'teacher' | 'cr' | 'gr';
export type AdminTargetAudienceRole = 'teacher' | 'cr' | 'gr' | 'student' | 'all';

export interface ResolvedRecipient {
  uid: string;
  email?: string;
  role: 'student' | 'cr' | 'gr' | 'teacher' | 'admin';
}

export interface ResolvedPushDevice {
  subscriptionDocId: string;
  uid: string;
  subscription: {
    endpoint: string;
    expirationTime?: number | null;
    keys: {
      p256dh: string;
      auth: string;
    };
  };
  preferences: PwaNotificationPreferences;
}

export interface CanonicalScope {
  classId: string | null;
  className: string | null;
  sectionId: string | null;
  sectionName: string | null;
  targetClass: string | null;
}

export interface AnnouncementResolutionInput {
  db: PushDbAdapter;
  caller: PushVerifiedCaller;
  userDoc: Record<string, any> | null;
  requestedAudienceRoles?: string[];
  requestedTeacherAudienceMode?: string | null;
  requestedClassId?: string | null;
  requestedSectionId?: string | null;
  requestedTargetClass?: string | null;
  requestedSubjectId?: string | null;
  requestedRecipientUids?: string[];
  targetGender?: AnnouncementGenderTarget;
  excludeAuthor?: boolean;
}

export type AnnouncementResolutionResult =
  | {
      ok: true;
      senderRole: AuthoritativeSenderRole;
      effectiveScope: CanonicalScope;
      effectiveAudienceRoles: Array<'student' | 'cr' | 'gr' | 'teacher'>;
      recipients: ResolvedRecipient[];
    }
  | {
      ok: false;
      statusCode: number;
      code: string;
      error: string;
    };

export interface SystemEventResolutionInput {
  db: PushDbAdapter;
  caller?: PushVerifiedCaller;
  idToken: string;
  isAdmin?: boolean;
  category: PwaNotificationCategory;
  classId?: string | null;
  sectionId?: string | null;
  targetClass?: string | null;
  audienceRoles?: string[];
  targetGender?: AnnouncementGenderTarget;
  explicitRecipientUids?: string[];
  excludeUid?: string;
}

function cleanStr(val: unknown): string {
  return String(val || '').trim();
}

function cleanLower(val: unknown): string {
  return cleanStr(val).toLowerCase();
}

function normalizeLabel(val: unknown): string {
  return cleanStr(val)
    .toLowerCase()
    .replace(/[·\-_\s]+/g, ' ')
    .trim();
}

function normalizeRoleList(rawRole: unknown, rawRoles: unknown): string[] {
  const list = Array.isArray(rawRoles)
    ? rawRoles.map((r) => cleanLower(r)).filter(Boolean)
    : [];
  const primary = cleanLower(rawRole);
  if (primary && !list.includes(primary)) list.push(primary);
  return list;
}

function normalizePrefs(raw: any): PwaNotificationPreferences {
  return {
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : true,
    announcements: raw?.announcements !== undefined ? Boolean(raw.announcements) : true,
    cancellations: raw?.cancellations !== undefined ? Boolean(raw.cancellations) : true,
    assignments: raw?.assignments !== undefined ? Boolean(raw.assignments) : true,
    marks: raw?.marks !== undefined ? Boolean(raw.marks) : true,
    scheduleReminders: raw?.scheduleReminders !== undefined ? Boolean(raw.scheduleReminders) : true,
    attendance: raw?.attendance !== undefined ? Boolean(raw.attendance) : true,
  };
}

export function isCategoryEnabledInPrefs(
  prefs: PwaNotificationPreferences,
  category: PwaNotificationCategory
): boolean {
  if (!prefs.enabled) return false;
  if (category === 'scheduleReminders') return prefs.scheduleReminders !== false;
  if (category === 'attendance') return prefs.attendance !== false;
  return Boolean(prefs[category]);
}

export function isAccountEligible(userDoc: Record<string, any> | null | undefined): boolean {
  if (!userDoc) return false;
  if (userDoc.isDeleted === true || userDoc.disabled === true || userDoc.archived === true) {
    return false;
  }
  const status = cleanLower(userDoc.status || 'active');
  if (INACTIVE_ACCOUNT_STATUSES.has(status)) {
    return false;
  }
  return true;
}

export function isAssignmentRecordActive(docData: Record<string, any> | null | undefined): boolean {
  if (!docData) return false;
  if (docData.isArchived === true || docData.isDeleted === true) return false;
  const status = cleanLower(docData.status || 'active');
  if (!status) return false;
  return status === 'active' && !INACTIVE_ROLE_STATUSES.has(status);
}

export function isUserTeacherStatusActive(userDoc: Record<string, any> | null | undefined): boolean {
  if (!isAccountEligible(userDoc)) return false;
  const roles = normalizeRoleList(userDoc?.role, userDoc?.roles);
  if (!roles.includes('teacher')) return false;
  const teacherStatus = cleanLower(userDoc?.teacherStatus || 'active');
  if (INACTIVE_ROLE_STATUSES.has(teacherStatus)) return false;
  return true;
}

export function isUserCrStatusActive(userDoc: Record<string, any> | null | undefined): boolean {
  if (!isAccountEligible(userDoc)) return false;
  const crStatus = cleanLower(userDoc?.crStatus);
  if (crStatus && INACTIVE_ROLE_STATUSES.has(crStatus)) return false;
  if (crStatus === 'none') return false;
  return true;
}

export function isUserGrStatusActive(userDoc: Record<string, any> | null | undefined): boolean {
  if (!isAccountEligible(userDoc)) return false;
  const grStatus = cleanLower(userDoc?.grStatus);
  if (grStatus && INACTIVE_ROLE_STATUSES.has(grStatus)) return false;
  if (grStatus === 'none') return false;
  return true;
}

/**
 * Fully paginates a Firestore collection without 500/1000 truncation.
 */
export async function listAllDocsPaginated(
  db: PushDbAdapter,
  collectionName: string,
  idToken: string
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  return db.listDocs(collectionName, idToken, UNBOUNDED_PAGINATION_LIMIT).catch(() => []);
}

/**
 * Loads ALL active pushSubscriptions for the given deduplicated UID list using
 * chunked Firestore `IN` queries (max 30 UIDs per query), with a full paginated fallback
 * if `queryDocs` is unavailable.
 *
 * SECURITY: Never reads or trusts `role`, `roles`, `classId`, `sectionId`, `assignedClass`,
 * `isCR`, or `isGR` on `pushSubscriptions`. Only `uid`, `subscription`, and `preferences` are used.
 */
export async function resolveSubscribedDevicesForUids(params: {
  db: PushDbAdapter;
  idToken: string;
  uids: string[];
  category: PwaNotificationCategory;
  usersByUid?: Map<string, Record<string, any>>;
}): Promise<ResolvedPushDevice[]> {
  const uniqueUids = Array.from(new Set(params.uids.map((u) => cleanStr(u)).filter(Boolean)));
  if (uniqueUids.length === 0) return [];

  const eligibleSet = new Set(uniqueUids);
  const subDocsById = new Map<string, Record<string, any>>();

  if (typeof params.db.queryDocs === 'function') {
    let querySucceeded = true;
    for (let i = 0; i < uniqueUids.length; i += FIRESTORE_IN_QUERY_CHUNK_SIZE) {
      const uidChunk = uniqueUids.slice(i, i + FIRESTORE_IN_QUERY_CHUNK_SIZE);
      try {
        const chunkDocs = await params.db.queryDocs(
          'pushSubscriptions',
          [{ field: 'uid', op: 'IN', value: uidChunk }],
          params.idToken,
          UNBOUNDED_PAGINATION_LIMIT
        );
        for (const doc of chunkDocs) {
          if (doc?.id && doc?.data) {
            subDocsById.set(doc.id, doc.data);
          }
        }
      } catch {
        querySucceeded = false;
        break;
      }
    }

    if (!querySucceeded) {
      const allSubs = await listAllDocsPaginated(params.db, 'pushSubscriptions', params.idToken);
      for (const doc of allSubs) {
        if (doc?.id && doc?.data && eligibleSet.has(cleanStr(doc.data.uid))) {
          subDocsById.set(doc.id, doc.data);
        }
      }
    }
  } else {
    const allSubs = await listAllDocsPaginated(params.db, 'pushSubscriptions', params.idToken);
    for (const doc of allSubs) {
      if (doc?.id && doc?.data && eligibleSet.has(cleanStr(doc.data.uid))) {
        subDocsById.set(doc.id, doc.data);
      }
    }
  }

  const devices: ResolvedPushDevice[] = [];
  const seenEndpointPerUid = new Set<string>();

  for (const [docId, data] of subDocsById.entries()) {
    const uid = cleanStr(data.uid);
    if (!uid || !eligibleSet.has(uid)) continue;

    // Validate live account status if user map is provided
    if (params.usersByUid && params.usersByUid.size > 0) {
      const userDoc = params.usersByUid.get(uid);
      if (userDoc && !isAccountEligible(userDoc)) continue;
    }

    const endpoint = cleanStr(data.subscription?.endpoint || data.endpoint);
    const p256dh = cleanStr(data.subscription?.keys?.p256dh);
    const auth = cleanStr(data.subscription?.keys?.auth);
    if (!endpoint.startsWith('https://') || !p256dh || !auth) continue;
    if (data.expiredAt || data.unsubscribedAt) continue;

    const userPrefs = params.usersByUid?.get(uid)?.notificationPreferences;
    const prefs = normalizePrefs(data.preferences || userPrefs);
    if (!isCategoryEnabledInPrefs(prefs, params.category)) continue;

    const dedupeKey = `${uid}::${endpoint}`;
    if (seenEndpointPerUid.has(dedupeKey)) continue;
    seenEndpointPerUid.add(dedupeKey);

    devices.push({
      subscriptionDocId: docId,
      uid,
      subscription: {
        endpoint,
        expirationTime:
          typeof data.subscription?.expirationTime === 'number' ||
          data.subscription?.expirationTime === null
            ? data.subscription.expirationTime
            : null,
        keys: { p256dh, auth },
      },
      preferences: prefs,
    });
  }

  return devices;
}

interface AuthoritativeDirectory {
  usersByUid: Map<string, Record<string, any>>;
  usersByEmail: Map<string, { uid: string; data: Record<string, any> }>;
  sectionsById: Map<string, Record<string, any>>;
  classesById: Map<string, Record<string, any>>;
  studentEnrollments: Array<{ id: string; data: Record<string, any> }>;
  crAssignments: Array<{ id: string; data: Record<string, any> }>;
  grAssignments: Array<{ id: string; data: Record<string, any> }>;
  teacherAssignments: Array<{ id: string; data: Record<string, any> }>;
  subjectTeacherAssignments: Array<{ id: string; data: Record<string, any> }>;
  subjects: Array<{ id: string; data: Record<string, any> }>;
}

async function loadAuthoritativeDirectory(
  db: PushDbAdapter,
  idToken: string
): Promise<AuthoritativeDirectory> {
  const [
    users,
    sections,
    academicClasses,
    studentEnrollments,
    crAssignments,
    grAssignments,
    teacherAssignments,
    subjectTeacherAssignments,
    subjects,
  ] = await Promise.all([
    listAllDocsPaginated(db, 'users', idToken),
    listAllDocsPaginated(db, 'sections', idToken),
    listAllDocsPaginated(db, 'academicClasses', idToken),
    listAllDocsPaginated(db, 'studentEnrollments', idToken),
    listAllDocsPaginated(db, 'crAssignments', idToken),
    listAllDocsPaginated(db, 'grAssignments', idToken),
    listAllDocsPaginated(db, 'teacherAssignments', idToken),
    listAllDocsPaginated(db, 'subjectTeacherAssignments', idToken),
    listAllDocsPaginated(db, 'subjects', idToken),
  ]);

  const usersByUid = new Map<string, Record<string, any>>();
  const usersByEmail = new Map<string, { uid: string; data: Record<string, any> }>();
  for (const u of users) {
    const data = u.data || {};
    const uid = cleanStr(data.uid || u.id);
    if (!uid) continue;
    const merged = { ...data, uid };
    usersByUid.set(uid, merged);
    const email = cleanLower(data.email);
    if (email) usersByEmail.set(email, { uid, data: merged });
  }

  const sectionsById = new Map<string, Record<string, any>>();
  for (const s of sections) {
    const data = s.data || {};
    const id = cleanStr(data.id || s.id);
    if (id) sectionsById.set(id.toLowerCase(), { ...data, id });
  }

  const classesById = new Map<string, Record<string, any>>();
  for (const c of academicClasses) {
    const data = c.data || {};
    const id = cleanStr(data.id || c.id);
    if (id) classesById.set(id.toLowerCase(), { ...data, id });
  }

  return {
    usersByUid,
    usersByEmail,
    sectionsById,
    classesById,
    studentEnrollments,
    crAssignments,
    grAssignments,
    teacherAssignments,
    subjectTeacherAssignments,
    subjects,
  };
}

function resolveDocClassId(
  docData: Record<string, any>,
  dir: AuthoritativeDirectory
): string | null {
  const direct = cleanStr(docData.classId || docData.academicClassId);
  if (direct) return direct;
  const secId = cleanStr(docData.sectionId);
  if (secId) {
    const secDoc = dir.sectionsById.get(secId.toLowerCase());
    const fromSec = cleanStr(secDoc?.classId || secDoc?.academicClassId);
    if (fromSec) return fromSec;
  }
  return null;
}

function resolveRecordUid(
  docData: Record<string, any>,
  uidKeys: string[],
  emailKeys: string[],
  dir: AuthoritativeDirectory
): string | null {
  for (const k of uidKeys) {
    const val = cleanStr(docData[k]);
    if (val) return val;
  }
  for (const k of emailKeys) {
    const em = cleanLower(docData[k]);
    if (em && dir.usersByEmail.has(em)) {
      return dir.usersByEmail.get(em)!.uid;
    }
  }
  return null;
}

/**
 * Checks whether a record matches a required (classId, sectionId) scope.
 * FAIL-CLOSED: If sectionId is required and the record has no sectionId, returns false.
 * If classId is required and the record has a classId (or section parent classId), both MUST match.
 */
function doesRecordMatchScope(params: {
  recordClassId: string | null;
  recordSectionId: string | null;
  scopeClassId: string | null;
  scopeSectionId: string | null;
}): boolean {
  const reqSec = cleanLower(params.scopeSectionId);
  const reqCls = cleanLower(params.scopeClassId);
  const recSec = cleanLower(params.recordSectionId);
  const recCls = cleanLower(params.recordClassId);

  if (reqSec) {
    // Section-scoped: MUST have non-empty sectionId matching exactly
    if (!recSec || recSec !== reqSec) return false;
    // If classId is also part of the scope, BOTH classId AND sectionId must match (fail-closed if missing/mismatched)
    if (reqCls) {
      if (!recCls || recCls !== reqCls) return false;
    }
    return true;
  }

  if (reqCls) {
    // Class-only scope: MUST have non-empty classId matching exactly
    if (!recCls || recCls !== reqCls) return false;
    return true;
  }

  // Institution-wide (no classId and no sectionId)
  return true;
}

function matchesGenderFilter(
  userDoc: Record<string, any> | undefined,
  enrollmentDoc: Record<string, any> | undefined,
  targetGender: AnnouncementGenderTarget
): boolean {
  if (targetGender !== 'male' && targetGender !== 'female') return true;
  const raw = cleanLower(userDoc?.gender || enrollmentDoc?.gender);
  const resolved = normalizeStudentGender(raw, 'male');
  return resolved === targetGender;
}

/**
 * Collects active CR UIDs (and their authoritative scopes) from `crAssignments` verified against `users`.
 */
function collectActiveCrAssignments(dir: AuthoritativeDirectory): Array<{
  uid: string;
  email?: string;
  classId: string | null;
  sectionId: string | null;
  assignedClass: string | null;
}> {
  const results: Array<{
    uid: string;
    email?: string;
    classId: string | null;
    sectionId: string | null;
    assignedClass: string | null;
  }> = [];

  for (const row of dir.crAssignments) {
    const d = row.data || {};
    if (!isAssignmentRecordActive(d)) continue;
    const uid = resolveRecordUid(d, ['studentUid', 'uid', 'userId'], ['studentEmail', 'email'], dir);
    if (!uid) continue;
    const userDoc = dir.usersByUid.get(uid);
    if (!isUserCrStatusActive(userDoc)) continue;

    const sectionId = cleanStr(d.sectionId) || null;
    const classId = resolveDocClassId(d, dir);
    if (!sectionId) continue; // Fail-closed: active CR assignment must bind to a real sectionId

    results.push({
      uid,
      email: cleanLower(userDoc?.email || d.studentEmail || d.email) || undefined,
      classId,
      sectionId,
      assignedClass: cleanStr(d.assignedClass) || null,
    });
  }

  return results;
}

/**
 * Collects active GR UIDs (and their authoritative scopes) from `grAssignments` verified against `users`.
 */
function collectActiveGrAssignments(dir: AuthoritativeDirectory): Array<{
  uid: string;
  email?: string;
  classId: string | null;
  sectionId: string | null;
  assignedClass: string | null;
}> {
  const results: Array<{
    uid: string;
    email?: string;
    classId: string | null;
    sectionId: string | null;
    assignedClass: string | null;
  }> = [];

  for (const row of dir.grAssignments) {
    const d = row.data || {};
    if (!isAssignmentRecordActive(d)) continue;
    const uid = resolveRecordUid(d, ['studentUid', 'uid', 'userId'], ['studentEmail', 'email'], dir);
    if (!uid) continue;
    const userDoc = dir.usersByUid.get(uid);
    if (!isUserGrStatusActive(userDoc)) continue;

    const sectionId = cleanStr(d.sectionId) || null;
    const classId = resolveDocClassId(d, dir);
    if (!sectionId) continue; // Fail-closed: active GR assignment must bind to a real sectionId

    results.push({
      uid,
      email: cleanLower(userDoc?.email || d.studentEmail || d.email) || undefined,
      classId,
      sectionId,
      assignedClass: cleanStr(d.assignedClass) || null,
    });
  }

  return results;
}

/**
 * Collects active Teacher scope assignments from `subjectTeacherAssignments` AND `teacherAssignments`
 * (plus active `subjects` docs when linked to a teacher UID), verified against active `users/{uid}`.
 */
function collectActiveTeacherScopes(dir: AuthoritativeDirectory): Array<{
  uid: string;
  email?: string;
  classId: string | null;
  sectionId: string | null;
  subjectId: string | null;
  assignedClass: string | null;
}> {
  const results: Array<{
    uid: string;
    email?: string;
    classId: string | null;
    sectionId: string | null;
    subjectId: string | null;
    assignedClass: string | null;
  }> = [];
  const seenKeys = new Set<string>();

  const pushScope = (entry: {
    uid: string;
    email?: string;
    classId: string | null;
    sectionId: string | null;
    subjectId: string | null;
    assignedClass: string | null;
  }) => {
    const key = `${entry.uid}|${cleanLower(entry.classId)}|${cleanLower(entry.sectionId)}|${cleanLower(entry.subjectId)}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    results.push(entry);
  };

  for (const sourceRows of [dir.subjectTeacherAssignments, dir.teacherAssignments]) {
    for (const row of sourceRows) {
      const d = row.data || {};
      if (!isAssignmentRecordActive(d)) continue;
      const uid = resolveRecordUid(d, ['teacherUid', 'uid', 'userId'], ['teacherEmail', 'email'], dir);
      if (!uid) continue;
      const userDoc = dir.usersByUid.get(uid);
      if (!isUserTeacherStatusActive(userDoc)) continue;

      const sectionId = cleanStr(d.sectionId) || null;
      const classId = resolveDocClassId(d, dir);
      const subjectId = cleanStr(d.subjectId || d.sectionSubjectOfferingId) || null;
      pushScope({
        uid,
        email: cleanLower(userDoc?.email || d.teacherEmail || d.email) || undefined,
        classId,
        sectionId,
        subjectId,
        assignedClass: cleanStr(d.assignedClass) || null,
      });
    }
  }

  for (const row of dir.subjects) {
    const d = row.data || {};
    const status = cleanLower(d.status || 'active');
    if (d.isArchived === true || status === 'archived' || status === 'unassigned' || status === 'revoked') {
      continue;
    }
    const uid = resolveRecordUid(
      d,
      ['teacherUid', 'assignedTeacherUid'],
      ['teacherEmail', 'assignedTeacherEmail'],
      dir
    );
    if (!uid) continue;
    const userDoc = dir.usersByUid.get(uid);
    if (!isUserTeacherStatusActive(userDoc)) continue;

    const sectionId = cleanStr(d.sectionId) || null;
    const classId = resolveDocClassId(d, dir);
    pushScope({
      uid,
      email: cleanLower(userDoc?.email || d.teacherEmail) || undefined,
      classId,
      sectionId,
      subjectId: cleanStr(d.id || row.id) || null,
      assignedClass: cleanStr(d.assignedClass) || null,
    });
  }

  return results;
}

/**
 * Collects active enrolled students from `studentEnrollments`, verified against active `users/{uid}`
 * and protected against stale enrollments after student section transfers.
 */
function collectActiveEnrolledStudents(dir: AuthoritativeDirectory): Array<{
  uid: string;
  email?: string;
  classId: string | null;
  sectionId: string | null;
  assignedClass: string | null;
  userDoc: Record<string, any>;
  enrollmentDoc: Record<string, any>;
}> {
  const results: Array<{
    uid: string;
    email?: string;
    classId: string | null;
    sectionId: string | null;
    assignedClass: string | null;
    userDoc: Record<string, any>;
    enrollmentDoc: Record<string, any>;
  }> = [];

  for (const row of dir.studentEnrollments) {
    const d = row.data || {};
    if (!isAssignmentRecordActive(d)) continue;
    const uid = resolveRecordUid(d, ['studentUid', 'uid', 'userId'], ['studentEmail', 'email'], dir);
    if (!uid) continue;
    const userDoc = dir.usersByUid.get(uid);
    if (!isAccountEligible(userDoc)) continue;

    const enrollmentSectionId = cleanStr(d.sectionId) || null;
    const enrollmentClassId = resolveDocClassId(d, dir);
    if (!enrollmentSectionId) continue; // Fail-closed: enrollment must specify sectionId

    // Transferred-student protection: if the user's authoritative current sectionId is set
    // to a DIFFERENT section than this enrollment doc, treat this enrollment as stale/transferred.
    const currentUserSectionId = cleanStr(userDoc?.sectionId);
    if (
      currentUserSectionId &&
      currentUserSectionId.toLowerCase() !== enrollmentSectionId.toLowerCase()
    ) {
      continue;
    }
    const currentUserClassId = cleanStr(userDoc?.classId);
    if (
      currentUserClassId &&
      enrollmentClassId &&
      currentUserClassId.toLowerCase() !== enrollmentClassId.toLowerCase()
    ) {
      continue;
    }

    results.push({
      uid,
      email: cleanLower(userDoc?.email || d.studentEmail || d.email) || undefined,
      classId: enrollmentClassId,
      sectionId: enrollmentSectionId,
      assignedClass: cleanStr(d.assignedClass || userDoc?.assignedClass) || null,
      userDoc: userDoc!,
      enrollmentDoc: d,
    });
  }

  return results;
}

/**
 * Resolves and validates optional classId / sectionId scope against `sections` and `academicClasses`.
 * - Section-only filter resolves its real parent `classId` from `sections` (or rejects invalid sections with 400).
 * - Class + section verifies the section truly belongs to that parent class.
 */
function resolveAndValidateAdminScope(params: {
  dir: AuthoritativeDirectory;
  requestedClassId: string | null;
  requestedSectionId: string | null;
  requestedTargetClass: string | null;
}): { ok: true; scope: CanonicalScope } | { ok: false; statusCode: number; code: string; error: string } {
  const { dir, requestedClassId, requestedSectionId, requestedTargetClass } = params;

  // 1. Section filter provided (with or without classId)
  if (requestedSectionId) {
    const secDoc = dir.sectionsById.get(requestedSectionId.toLowerCase());
    if (secDoc) {
      const secStatus = cleanLower(secDoc.status || 'active');
      if (secStatus === 'archived' || secStatus === 'deleted') {
        return {
          ok: false,
          statusCode: 400,
          code: 'INVALID_SECTION_ID',
          error: 'The requested section is archived or no longer active.',
        };
      }
      const parentClassId = cleanStr(secDoc.classId || secDoc.academicClassId) || null;
      if (
        requestedClassId &&
        parentClassId &&
        parentClassId.toLowerCase() !== requestedClassId.toLowerCase()
      ) {
        return {
          ok: false,
          statusCode: 400,
          code: 'SECTION_CLASS_MISMATCH',
          error: 'The selected section does not belong to the specified class.',
        };
      }
      const effectiveClassId = parentClassId || requestedClassId;
      const clsDoc = effectiveClassId ? dir.classesById.get(effectiveClassId.toLowerCase()) : undefined;
      return {
        ok: true,
        scope: {
          classId: effectiveClassId,
          className: cleanStr(clsDoc?.name || secDoc.className) || null,
          sectionId: cleanStr(secDoc.id || requestedSectionId),
          sectionName: cleanStr(secDoc.name) || null,
          targetClass:
            requestedTargetClass ||
            cleanStr(secDoc.label) ||
            [cleanStr(clsDoc?.name || secDoc.className), cleanStr(secDoc.name)].filter(Boolean).join(' ') ||
            null,
        },
      };
    }

    // If `sections` collection is populated and sectionId wasn't found, reject invalid section
    if (dir.sectionsById.size > 0) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_SECTION_ID',
        error: 'Invalid or unknown sectionId.',
      };
    }

    // Minimal fixture without `sections` collection: infer parent classId from active records
    let inferredClassId: string | null = null;
    for (const list of [
      dir.studentEnrollments,
      dir.crAssignments,
      dir.grAssignments,
      dir.subjectTeacherAssignments,
      dir.teacherAssignments,
    ]) {
      const match = list.find(
        (r) => cleanLower(r.data?.sectionId) === requestedSectionId.toLowerCase() && cleanStr(r.data?.classId)
      );
      if (match) {
        inferredClassId = cleanStr(match.data.classId);
        break;
      }
    }

    if (!inferredClassId && !requestedClassId) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_SECTION_ID',
        error: 'Unable to resolve a valid parent class for the requested sectionId.',
      };
    }
    if (
      requestedClassId &&
      inferredClassId &&
      inferredClassId.toLowerCase() !== requestedClassId.toLowerCase()
    ) {
      return {
        ok: false,
        statusCode: 400,
        code: 'SECTION_CLASS_MISMATCH',
        error: 'The selected section does not belong to the specified class.',
      };
    }

    return {
      ok: true,
      scope: {
        classId: inferredClassId || requestedClassId,
        className: null,
        sectionId: requestedSectionId,
        sectionName: null,
        targetClass: requestedTargetClass,
      },
    };
  }

  // 2. Class-only filter
  if (requestedClassId) {
    const clsDoc = dir.classesById.get(requestedClassId.toLowerCase());
    if (!clsDoc && dir.classesById.size > 0) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_CLASS_ID',
        error: 'Invalid or unknown classId.',
      };
    }
    if (clsDoc && (cleanLower(clsDoc.status) === 'archived' || cleanLower(clsDoc.status) === 'deleted')) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_CLASS_ID',
        error: 'The requested class is archived or inactive.',
      };
    }
    return {
      ok: true,
      scope: {
        classId: cleanStr(clsDoc?.id || requestedClassId),
        className: cleanStr(clsDoc?.name) || null,
        sectionId: null,
        sectionName: null,
        targetClass: requestedTargetClass || cleanStr(clsDoc?.name) || null,
      },
    };
  }

  // 3. Institution-wide (no classId and no sectionId)
  return {
    ok: true,
    scope: {
      classId: null,
      className: null,
      sectionId: null,
      sectionName: null,
      targetClass: null,
    },
  };
}

/**
 * Resolves caller authorization AND authoritative recipient UIDs for Announcement broadcasts.
 * Implements Requirements 1, 2, 3, 4, and 5 with strict server-side enforcement.
 */
export async function authorizeAndResolveAnnouncementRecipients(
  input: AnnouncementResolutionInput
): Promise<AnnouncementResolutionResult> {
  const { db, caller } = input;
  const userDoc = input.userDoc ?? (await db.getDoc('users', caller.uid, caller.idToken).catch(() => null));

  // Verify account is active (except Master Admin email bootstrap if userDoc not yet provisioned)
  const isBootstrapMasterAdmin = isMasterAdminEmailPolicy(caller.email);
  if (userDoc && !isAccountEligible(userDoc)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'ACCOUNT_SUSPENDED',
      error: 'Suspended, revoked, pending, or inactive accounts cannot publish announcements.',
    };
  }

  const callerRoles = normalizeRoleList(userDoc?.role, userDoc?.roles);
  let isAdmin =
    isBootstrapMasterAdmin ||
    callerRoles.includes('admin') ||
    callerRoles.includes('master_admin');
  if (!isAdmin) {
    const adminDoc = await db.getDoc('admins', caller.uid, caller.idToken).catch(() => null);
    if (adminDoc && isAssignmentRecordActive(adminDoc)) {
      isAdmin = true;
    }
  }

  const dir = await loadAuthoritativeDirectory(db, caller.idToken);
  if (userDoc && !dir.usersByUid.has(caller.uid)) {
    dir.usersByUid.set(caller.uid, { ...userDoc, uid: caller.uid });
  }

  const requestedClassId = cleanStr(input.requestedClassId) || null;
  const requestedSectionId = cleanStr(input.requestedSectionId) || null;
  const requestedTargetClass = cleanStr(input.requestedTargetClass) || null;
  const targetGender: AnnouncementGenderTarget =
    input.targetGender === 'male' || input.targetGender === 'female' ? input.targetGender : 'all';
  const excludeAuthor = input.excludeAuthor !== false;

  const activeCRs = collectActiveCrAssignments(dir);
  const activeGRs = collectActiveGrAssignments(dir);
  const activeTeachers = collectActiveTeacherScopes(dir);
  const activeStudents = collectActiveEnrolledStudents(dir);

  const activeCrUidSet = new Set(activeCRs.map((c) => c.uid));
  const activeGrUidSet = new Set(activeGRs.map((g) => g.uid));

  const dedupedRecipients = new Map<string, ResolvedRecipient>();
  const addRecipient = (rec: ResolvedRecipient) => {
    if (!rec.uid) return;
    if (excludeAuthor && rec.uid === caller.uid) return;
    if (!dedupedRecipients.has(rec.uid)) {
      dedupedRecipients.set(rec.uid, rec);
    }
  };

  // =========================================================================
  // 1. AUTHORIZED ADMIN / MASTER_ADMIN ANNOUNCEMENTS (Requirement 4)
  // =========================================================================
  if (isAdmin) {
    const scopeResult = resolveAndValidateAdminScope({
      dir,
      requestedClassId,
      requestedSectionId,
      requestedTargetClass,
    });
    if (!scopeResult.ok) return scopeResult;
    const scope = scopeResult.scope;

    const rawAudiences = Array.isArray(input.requestedAudienceRoles)
      ? input.requestedAudienceRoles.map((r) => cleanLower(r)).filter(Boolean)
      : [];

    if (rawAudiences.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        code: 'AUDIENCE_REQUIRED',
        error: 'Select at least one target audience (teachers, crs, grs, students, or all).',
      };
    }

    const allowedAdminAudiences = new Set([
      'teacher',
      'teachers',
      'cr',
      'crs',
      'gr',
      'grs',
      'student',
      'students',
      'all',
    ]);
    for (const a of rawAudiences) {
      if (!allowedAdminAudiences.has(a)) {
        return {
          ok: false,
          statusCode: 400,
          code: 'INVALID_AUDIENCE',
          error: `Unsupported announcement audience "${a}".`,
        };
      }
    }

    const normalizedAudiences = new Set<'teacher' | 'cr' | 'gr' | 'student'>();
    const isAllSelected = rawAudiences.includes('all');
    if (isAllSelected) {
      normalizedAudiences.add('teacher');
      normalizedAudiences.add('cr');
      normalizedAudiences.add('gr');
      normalizedAudiences.add('student');
    } else {
      for (const a of rawAudiences) {
        if (a === 'teacher' || a === 'teachers') normalizedAudiences.add('teacher');
        if (a === 'cr' || a === 'crs') normalizedAudiences.add('cr');
        if (a === 'gr' || a === 'grs') normalizedAudiences.add('gr');
        if (a === 'student' || a === 'students') normalizedAudiences.add('student');
      }
    }

    const isScoped = Boolean(scope.classId || scope.sectionId);

    // A. Teachers
    if (normalizedAudiences.has('teacher')) {
      if (isScoped) {
        // Class-only or Class+Section: resolve teachers via active teacherAssignments / subjectTeacherAssignments
        for (const t of activeTeachers) {
          if (
            doesRecordMatchScope({
              recordClassId: t.classId,
              recordSectionId: t.sectionId,
              scopeClassId: scope.classId,
              scopeSectionId: scope.sectionId,
            })
          ) {
            addRecipient({ uid: t.uid, email: t.email, role: 'teacher' });
          }
        }
      } else {
        // Institution-wide teachers: all active teacher accounts
        for (const [uid, u] of dir.usersByUid.entries()) {
          if (!isUserTeacherStatusActive(u)) continue;
          addRecipient({ uid, email: cleanLower(u.email) || undefined, role: 'teacher' });
        }
      }
    }

    // B. Active CRs
    if (normalizedAudiences.has('cr')) {
      for (const cr of activeCRs) {
        if (
          !doesRecordMatchScope({
            recordClassId: cr.classId,
            recordSectionId: cr.sectionId,
            scopeClassId: scope.classId,
            scopeSectionId: scope.sectionId,
          })
        ) {
          continue;
        }
        const u = dir.usersByUid.get(cr.uid);
        if (!matchesGenderFilter(u, undefined, targetGender)) continue;
        addRecipient({ uid: cr.uid, email: cr.email, role: 'cr' });
      }
    }

    // C. Active GRs
    if (normalizedAudiences.has('gr')) {
      for (const gr of activeGRs) {
        if (
          !doesRecordMatchScope({
            recordClassId: gr.classId,
            recordSectionId: gr.sectionId,
            scopeClassId: scope.classId,
            scopeSectionId: scope.sectionId,
          })
        ) {
          continue;
        }
        const u = dir.usersByUid.get(gr.uid);
        if (!matchesGenderFilter(u, undefined, targetGender)) continue;
        addRecipient({ uid: gr.uid, email: gr.email, role: 'gr' });
      }
    }

    // D. Regular Enrolled Students (distinct from active CR/GR audiences per Requirement 4)
    if (normalizedAudiences.has('student')) {
      for (const st of activeStudents) {
        // Keep active CR/GR recipients in their own explicitly selectable audience groups
        if (activeCrUidSet.has(st.uid) || activeGrUidSet.has(st.uid)) {
          continue;
        }
        if (
          !doesRecordMatchScope({
            recordClassId: st.classId,
            recordSectionId: st.sectionId,
            scopeClassId: scope.classId,
            scopeSectionId: scope.sectionId,
          })
        ) {
          continue;
        }
        if (!matchesGenderFilter(st.userDoc, st.enrollmentDoc, targetGender)) continue;
        addRecipient({ uid: st.uid, email: st.email, role: 'student' });
      }
    }

    // E. For institution-wide 'all', also include any other active non-student/non-teacher admin accounts
    // ONLY if explicitly all-users without scope (other active admins; author excluded by default).
    if (isAllSelected && !isScoped) {
      for (const [uid, u] of dir.usersByUid.entries()) {
        if (!isAccountEligible(u)) continue;
        const uRoles = normalizeRoleList(u.role, u.roles);
        if (uRoles.includes('admin') || uRoles.includes('master_admin')) {
          addRecipient({ uid, email: cleanLower(u.email) || undefined, role: 'admin' });
        }
      }
    }

    return {
      ok: true,
      senderRole: 'admin',
      effectiveScope: scope,
      effectiveAudienceRoles: Array.from(normalizedAudiences),
      recipients: Array.from(dedupedRecipients.values()),
    };
  }

  // =========================================================================
  // 2. ACTIVE TEACHER ANNOUNCEMENTS — ENROLLED STUDENTS IN AUTHORIZED SECTION
  // =========================================================================
  if (isUserTeacherStatusActive(userDoc)) {
    const teacherScopes = activeTeachers.filter((t) => t.uid === caller.uid);
    if (teacherScopes.length === 0) {
      return {
        ok: false,
        statusCode: 403,
        code: 'NO_ACTIVE_TEACHER_ASSIGNMENTS',
        error: 'Teachers must have at least one active assigned class/section to publish announcements.',
      };
    }

    // Reject client-supplied arbitrary recipient UIDs outright
    if (Array.isArray(input.requestedRecipientUids) && input.requestedRecipientUids.length > 0) {
      return {
        ok: false,
        statusCode: 403,
        code: 'TEACHER_ANNOUNCEMENT_AUDIENCE_RESTRICTED',
        error:
          'Teacher announcements must target enrolled students in an authorized class and section rather than arbitrary user IDs.',
      };
    }

    // Confirmed policy: Teachers may target ONLY students enrolled in their authorized class/section.
    // Do not allow extra CR/GR-only audiences, teacher/admin audiences, or global targeting.
    const rawMode = cleanLower(input.requestedTeacherAudienceMode);
    const allowedModes = new Set(['', 'enrolled_students', 'section_students', 'students', 'students_and_cr']);
    if (!allowedModes.has(rawMode)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'TEACHER_ANNOUNCEMENT_AUDIENCE_RESTRICTED',
        error:
          'Teachers can send announcements only to students enrolled in their authorized class and section.',
      };
    }

    const rawRoles = Array.isArray(input.requestedAudienceRoles)
      ? input.requestedAudienceRoles.map((r) => cleanLower(r)).filter(Boolean)
      : [];

    if (rawRoles.some((r) => r !== 'student' && r !== 'students')) {
      return {
        ok: false,
        statusCode: 403,
        code: 'TEACHER_ANNOUNCEMENT_AUDIENCE_RESTRICTED',
        error:
          'Teachers can send announcements only to enrolled students in their authorized class and section.',
      };
    }

    // Validate section/class/subject scope strictly against teacher's active assignments (no global student targeting)
    if (!requestedSectionId) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN_SCOPE',
        error: 'Teachers must specify an authorized sectionId when publishing an announcement.',
      };
    }

    const reqSubjectId = cleanLower(input.requestedSubjectId);
    const matchingScope = teacherScopes.find((s) => {
      if (!s.sectionId || s.sectionId.toLowerCase() !== requestedSectionId.toLowerCase()) {
        return false;
      }
      if (requestedClassId && s.classId && s.classId.toLowerCase() !== requestedClassId.toLowerCase()) {
        return false;
      }
      if (reqSubjectId && (!s.subjectId || s.subjectId.toLowerCase() !== reqSubjectId)) {
        return false;
      }
      return true;
    });

    if (!matchingScope) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN_SCOPE',
        error: 'You are not actively assigned to teach the requested class/section/subject.',
      };
    }

    const effectiveClassId = matchingScope.classId || resolveDocClassId({ sectionId: matchingScope.sectionId }, dir);
    const effectiveSectionId = matchingScope.sectionId;
    if (!effectiveSectionId) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN_SCOPE',
        error: 'Teacher assignment is missing an active sectionId.',
      };
    }
    if (requestedClassId && effectiveClassId && requestedClassId.toLowerCase() !== effectiveClassId.toLowerCase()) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN_SCOPE',
        error: 'Requested classId does not match your authorized section assignment.',
      };
    }

    // Resolve ONLY actively enrolled students matching BOTH effectiveClassId AND effectiveSectionId.
    // A CR or GR receives this announcement ONLY when they are also an actively enrolled student
    // in this exact authorized section (via active studentEnrollments).
    for (const stu of activeStudents) {
      if (
        doesRecordMatchScope({
          recordClassId: stu.classId,
          recordSectionId: stu.sectionId,
          scopeClassId: effectiveClassId,
          scopeSectionId: effectiveSectionId,
        })
      ) {
        addRecipient({ uid: stu.uid, email: stu.email, role: 'student' });
      }
    }

    const secDoc = dir.sectionsById.get(effectiveSectionId.toLowerCase());
    const clsDoc = effectiveClassId ? dir.classesById.get(effectiveClassId.toLowerCase()) : undefined;

    return {
      ok: true,
      senderRole: 'teacher',
      effectiveScope: {
        classId: effectiveClassId,
        className: cleanStr(clsDoc?.name || secDoc?.className) || null,
        sectionId: effectiveSectionId,
        sectionName: cleanStr(secDoc?.name) || null,
        targetClass: matchingScope.assignedClass || requestedTargetClass || cleanStr(secDoc?.label) || null,
      },
      effectiveAudienceRoles: ['student'],
      recipients: Array.from(dedupedRecipients.values()),
    };
  }

  // =========================================================================
  // 3. ACTIVE CR & GR ANNOUNCEMENTS — OWN ACTIVE CLASS & SECTION ONLY (Reqs 1 & 2)
  // =========================================================================
  const callerActiveCr = activeCRs.find((c) => c.uid === caller.uid) || null;
  const callerActiveGr = activeGRs.find((g) => g.uid === caller.uid) || null;

  if (!callerActiveCr && !callerActiveGr) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_PUSH_DISPATCH',
      error: 'Only Master Admin, active Teachers, or active CR/GR accounts with valid assignments can publish announcements.',
    };
  }

  // Pick the active representative record (prefer GR if caller is active GR without active CR)
  const repRecord = callerActiveCr || callerActiveGr!;
  const senderRole: 'cr' | 'gr' = callerActiveCr ? 'cr' : 'gr';

  const authClassId = repRecord.classId;
  const authSectionId = repRecord.sectionId;
  if (!authClassId || !authSectionId) {
    return {
      ok: false,
      statusCode: 403,
      code: 'INCOMPLETE_ASSIGNMENT_SCOPE',
      error: `Active ${senderRole.toUpperCase()} assignment must include both classId and sectionId.`,
    };
  }

  // Reject any client attempt to target a different classId, sectionId, or arbitrary recipientUids
  if (requestedClassId && requestedClassId.toLowerCase() !== authClassId.toLowerCase()) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_SCOPE',
      error: `${senderRole.toUpperCase()} accounts can only publish announcements to their own assigned class.`,
    };
  }
  if (requestedSectionId && requestedSectionId.toLowerCase() !== authSectionId.toLowerCase()) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_SCOPE',
      error: `${senderRole.toUpperCase()} accounts can only publish announcements to their own assigned section.`,
    };
  }
  if (
    requestedTargetClass &&
    repRecord.assignedClass &&
    normalizeLabel(requestedTargetClass) !== normalizeLabel(repRecord.assignedClass)
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_SCOPE',
      error: `${senderRole.toUpperCase()} accounts cannot target another class or section label.`,
    };
  }

  const rawRepAudiences = Array.isArray(input.requestedAudienceRoles)
    ? input.requestedAudienceRoles.map((r) => cleanLower(r)).filter(Boolean)
    : [];
  if (
    rawRepAudiences.some(
      (r) => r === 'teacher' || r === 'teachers' || r === 'admin' || r === 'master_admin' || r === 'all'
    )
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_SCOPE',
      error: `${senderRole.toUpperCase()} announcements can only target enrolled students in their own section.`,
    };
  }

  if (Array.isArray(input.requestedRecipientUids) && input.requestedRecipientUids.length > 0) {
    // Verify every explicit UID belongs to the rep's own active (classId, sectionId) enrollments
    const ownSectionStudentUids = new Set(
      activeStudents
        .filter((st) =>
          doesRecordMatchScope({
            recordClassId: st.classId,
            recordSectionId: st.sectionId,
            scopeClassId: authClassId,
            scopeSectionId: authSectionId,
          })
        )
        .map((st) => st.uid)
    );
    for (const uid of input.requestedRecipientUids) {
      if (uid === caller.uid) continue;
      if (!ownSectionStudentUids.has(uid)) {
        return {
          ok: false,
          statusCode: 403,
          code: 'FORBIDDEN_SCOPE',
          error: `${senderRole.toUpperCase()} accounts cannot target recipients outside their assigned section.`,
        };
      }
    }
  }

  // Resolve active students from `studentEnrollments` matching BOTH authClassId AND authSectionId
  for (const st of activeStudents) {
    if (
      !doesRecordMatchScope({
        recordClassId: st.classId,
        recordSectionId: st.sectionId,
        scopeClassId: authClassId,
        scopeSectionId: authSectionId,
      })
    ) {
      continue;
    }
    if (!matchesGenderFilter(st.userDoc, st.enrollmentDoc, targetGender)) continue;
    const role: 'student' | 'cr' | 'gr' = activeCrUidSet.has(st.uid)
      ? 'cr'
      : activeGrUidSet.has(st.uid)
        ? 'gr'
        : 'student';
    addRecipient({ uid: st.uid, email: st.email, role });
  }

  const secDoc = dir.sectionsById.get(authSectionId.toLowerCase());
  const clsDoc = dir.classesById.get(authClassId.toLowerCase());

  return {
    ok: true,
    senderRole,
    effectiveScope: {
      classId: authClassId,
      className: cleanStr(clsDoc?.name || secDoc?.className) || null,
      sectionId: authSectionId,
      sectionName: cleanStr(secDoc?.name) || null,
      targetClass: repRecord.assignedClass || cleanStr(secDoc?.label) || null,
    },
    effectiveAudienceRoles: ['student'],
    recipients: Array.from(dedupedRecipients.values()),
  };
}

/**
 * Authoritative Recipient Resolution for NON-ANNOUNCEMENT System Events
 * (assignments, cancellations, marks, quizzes, attendance, schedule reminders).
 *
 * Preserves existing teacher/CR/GR/Admin academic event delivery while NEVER trusting
 * stale `pushSubscriptions` role/section metadata and failing closed on missing sectionId.
 */
export async function resolveAuthoritativeSystemEventRecipients(
  input: SystemEventResolutionInput
): Promise<ResolvedRecipient[]> {
  const dir = await loadAuthoritativeDirectory(input.db, input.idToken);
  const excludeUid = cleanStr(input.excludeUid);
  const targetGender: AnnouncementGenderTarget =
    input.targetGender === 'male' || input.targetGender === 'female' ? input.targetGender : 'all';

  const deduped = new Map<string, ResolvedRecipient>();
  const add = (r: ResolvedRecipient) => {
    if (!r.uid || (excludeUid && r.uid === excludeUid)) return;
    if (!deduped.has(r.uid)) deduped.set(r.uid, r);
  };

  // 1. Explicit UIDs (e.g., individual marks published, single-teacher alert, quiz assistant)
  if (Array.isArray(input.explicitRecipientUids) && input.explicitRecipientUids.length > 0) {
    for (const rawUid of input.explicitRecipientUids) {
      const uid = cleanStr(rawUid);
      if (!uid) continue;
      const u = dir.usersByUid.get(uid);
      if (u && !isAccountEligible(u)) continue;
      const roles = normalizeRoleList(u?.role, u?.roles);
      const role: ResolvedRecipient['role'] = roles.includes('teacher')
        ? 'teacher'
        : roles.includes('cr')
          ? 'cr'
          : roles.includes('gr')
            ? 'gr'
            : roles.includes('admin') || roles.includes('master_admin')
              ? 'admin'
              : 'student';
      add({ uid, email: cleanLower(u?.email) || undefined, role });
    }
    return Array.from(deduped.values());
  }

  const activeStudents = collectActiveEnrolledStudents(dir);
  const activeCRs = collectActiveCrAssignments(dir);
  const activeGRs = collectActiveGrAssignments(dir);
  const activeTeachers = collectActiveTeacherScopes(dir);
  const activeCrUidSet = new Set(activeCRs.map((c) => c.uid));
  const activeGrUidSet = new Set(activeGRs.map((g) => g.uid));

  const scopeSectionId = cleanStr(input.sectionId) || null;
  const scopeClassId =
    cleanStr(input.classId) ||
    (scopeSectionId ? resolveDocClassId({ sectionId: scopeSectionId }, dir) : null);
  const scopeTargetClass = cleanStr(input.targetClass) || null;

  const audienceRoles = Array.isArray(input.audienceRoles)
    ? input.audienceRoles.map((r) => cleanLower(r)).filter(Boolean)
    : [];

  // 2. Section- or Class-scoped academic system event (e.g., assignment upload, class cancellation, quiz published)
  if (scopeSectionId || scopeClassId || scopeTargetClass) {
    const matchesTarget = (rec: {
      classId: string | null;
      sectionId: string | null;
      assignedClass: string | null;
    }): boolean => {
      if (scopeSectionId) {
        return doesRecordMatchScope({
          recordClassId: rec.classId,
          recordSectionId: rec.sectionId,
          scopeClassId,
          scopeSectionId,
        });
      }
      if (scopeClassId) {
        return doesRecordMatchScope({
          recordClassId: rec.classId,
          recordSectionId: rec.sectionId,
          scopeClassId,
          scopeSectionId: null,
        });
      }
      if (scopeTargetClass && rec.assignedClass) {
        return normalizeLabel(rec.assignedClass) === normalizeLabel(scopeTargetClass);
      }
      return false;
    };

    const wantsStudents =
      audienceRoles.length === 0 || audienceRoles.includes('student') || audienceRoles.includes('all');
    const wantsCR =
      audienceRoles.length === 0 ||
      audienceRoles.includes('cr') ||
      audienceRoles.includes('student') ||
      audienceRoles.includes('all');
    const wantsGR =
      audienceRoles.length === 0 ||
      audienceRoles.includes('gr') ||
      audienceRoles.includes('student') ||
      audienceRoles.includes('all');
    const wantsTeachers = audienceRoles.includes('teacher') || audienceRoles.includes('all');

    if (wantsStudents) {
      for (const st of activeStudents) {
        if (!matchesTarget(st)) continue;
        if (!matchesGenderFilter(st.userDoc, st.enrollmentDoc, targetGender)) continue;
        const role: 'student' | 'cr' | 'gr' = activeCrUidSet.has(st.uid)
          ? 'cr'
          : activeGrUidSet.has(st.uid)
            ? 'gr'
            : 'student';
        add({ uid: st.uid, email: st.email, role });
      }
    }
    if (wantsCR) {
      for (const cr of activeCRs) {
        if (!matchesTarget(cr)) continue;
        const u = dir.usersByUid.get(cr.uid);
        if (!matchesGenderFilter(u, undefined, targetGender)) continue;
        add({ uid: cr.uid, email: cr.email, role: 'cr' });
      }
    }
    if (wantsGR) {
      for (const gr of activeGRs) {
        if (!matchesTarget(gr)) continue;
        const u = dir.usersByUid.get(gr.uid);
        if (!matchesGenderFilter(u, undefined, targetGender)) continue;
        add({ uid: gr.uid, email: gr.email, role: 'gr' });
      }
    }
    if (wantsTeachers) {
      for (const t of activeTeachers) {
        if (!matchesTarget(t)) continue;
        add({ uid: t.uid, email: t.email, role: 'teacher' });
      }
    }

    return Array.from(deduped.values());
  }

  // 3. Institution-wide system event (Admin only; non-admin fails closed with 0 recipients)
  if (!input.isAdmin) return [];

  for (const [uid, u] of dir.usersByUid.entries()) {
    if (!isAccountEligible(u)) continue;
    const roles = normalizeRoleList(u.role, u.roles);
    if (activeCrUidSet.has(uid) && !roles.includes('cr')) roles.push('cr');
    if (activeGrUidSet.has(uid) && !roles.includes('gr')) roles.push('gr');
    if (audienceRoles.length > 0 && !audienceRoles.includes('all')) {
      const matched = roles.some((r) => audienceRoles.includes(r));
      if (!matched) continue;
    }
    const role: ResolvedRecipient['role'] = roles.includes('teacher')
      ? 'teacher'
      : roles.includes('cr')
        ? 'cr'
        : roles.includes('gr')
          ? 'gr'
          : roles.includes('admin') || roles.includes('master_admin')
            ? 'admin'
            : 'student';
    add({ uid, email: cleanLower(u.email) || undefined, role });
  }

  return Array.from(deduped.values());
}
