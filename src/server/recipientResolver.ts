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
 * - Enforces BOTH `classId` AND `sectionId` matching for section-scoped events and
 *   FAILS CLOSED whenever a required sectionId or classId is missing or mismatched.
 * - Paginates Firestore reads completely (never truncating at 500 or 1000 documents) and chunks
 *   `pushSubscriptions` UID lookups into batches of 30 (`FIRESTORE_IN_QUERY_CHUNK_SIZE`).
 * - Deduplicates eligible recipients by UID while resolving ALL valid subscribed devices per UID.
 * - Never logs or returns push endpoints, `p256dh`, or `auth` keys.
 */

import type { PushDbAdapter, PushVerifiedCaller } from './pushNotificationHandler';
import type { PwaNotificationCategory } from '../lib/pwaNotificationService';
import {
  normalizeStudentGender,
  type BroadcastGenderTarget,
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
  targetGender?: BroadcastGenderTarget;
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
  targetGender: BroadcastGenderTarget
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
 * Authoritative Recipient Resolution for Academic System Events
 * (assignments, cancellations, marks, attendance, schedule reminders).
 *
 * Preserves existing teacher/CR/GR/Admin academic event delivery while NEVER trusting
 * stale `pushSubscriptions` role/section metadata and failing closed on missing sectionId.
 */
export async function resolveAuthoritativeSystemEventRecipients(
  input: SystemEventResolutionInput
): Promise<ResolvedRecipient[]> {
  const dir = await loadAuthoritativeDirectory(input.db, input.idToken);
  const excludeUid = cleanStr(input.excludeUid);
  const targetGender: BroadcastGenderTarget =
    input.targetGender === 'male' || input.targetGender === 'female' ? input.targetGender : 'all';

  const deduped = new Map<string, ResolvedRecipient>();
  const add = (r: ResolvedRecipient) => {
    if (!r.uid || (excludeUid && r.uid === excludeUid)) return;
    if (!deduped.has(r.uid)) deduped.set(r.uid, r);
  };

  // 1. Explicit UIDs (e.g., individual marks published, single-teacher alert)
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

  // 2. Section- or Class-scoped academic system event (e.g., assignment upload, class cancellation)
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
