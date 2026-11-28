import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
import { fanOutNotificationsAndPush } from './pushNotificationHandler';
import {
  formatQuizAssistantMinimalPayload,
  formatQuizMarksMinimalPayload,
} from '../lib/notificationPolicy';
import {
  EligibleAssistantCandidate,
  MarkConflictDetail,
  MarkEntryInputRow,
  QUIZ_INSTITUTION_ID,
  QUIZ_INSTITUTION_NAME,
  QuizAuditEvent,
  QuizAuditEventType,
  QuizMarkEntryTask,
  QuizRecord,
  QuizStudentResult,
  computeQuizSummaryStats,
  deriveNonFinalizedQuizStatus,
  evaluateMarkRowWritePermission,
  isTaskEffectivelyActive,
  sortQuizStudentRows,
  validateAssistantExpiryHours,
  validateObtainedMark,
  validateQuizDraftInput,
} from '../lib/quizPolicy';
import {
  formatSectionDisplayLabel,
  normalizeAcademicKey,
} from '../lib/academicStructurePolicy';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';
import { isUserCR, isUserGR, normalizeStudentGender } from '../data/adminData';
import type { AdminUser, StudentGender, SubjectTeacherAssignment } from '../data/adminData';
import type {
  FirestoreFieldFilter,
  InvitationVerifiedCaller,
  TeacherInvitationDbAdapter,
  TeacherInvitationTxContext,
} from './teacherInvitationHandler';

export type QuizVerifiedCaller = InvitationVerifiedCaller;
export type QuizDbAdapter = TeacherInvitationDbAdapter;

export interface QuizRouterDeps {
  authenticate: (req: Request) => Promise<QuizVerifiedCaller | null>;
  db: QuizDbAdapter;
  now?: () => number;
}

const FINALIZATION_CHUNK_SIZE = 200;

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function cleanStr(val: unknown): string {
  return String(val ?? '').trim();
}

function stripSyntheticId<T extends Record<string, any>>(data: T | null | undefined): Omit<T, 'id'> {
  if (!data || typeof data !== 'object') return {} as Omit<T, 'id'>;
  const copy = { ...data } as Record<string, any>;
  delete copy.id;
  return copy as Omit<T, 'id'>;
}

function hydrateQuizStudentRow(docId: string, data: Record<string, any> | null | undefined): QuizStudentResult {
  const base = stripSyntheticId(data) as QuizStudentResult;
  return {
    ...base,
    studentUid: docId,
    ...(base.gender ? { gender: normalizeStudentGender(base.gender) } : {}),
  };
}

async function queryDocsWithFallback(
  db: QuizDbAdapter,
  collection: string,
  filters: FirestoreFieldFilter[],
  idToken: string,
  maxDocs = 500
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  if (typeof db.queryDocs === 'function') {
    return db.queryDocs(collection, filters, idToken, maxDocs);
  }
  const all = await db.listDocs(collection, idToken, maxDocs);
  return all.filter((item) =>
    filters.every((f) => {
      const op = f.op || 'EQUAL';
      const val = item.data?.[f.field];
      if (op === 'EQUAL') return val === f.value;
      if (op === 'NOT_EQUAL') return val !== f.value;
      if (op === 'IN') return Array.isArray(f.value) && f.value.includes(val);
      return true;
    })
  );
}

async function patchOrSetDoc(
  target: Pick<QuizDbAdapter, 'patchDoc' | 'setDoc'>,
  col: string,
  docId: string,
  partialData: Record<string, any>,
  fullFallback: Record<string, any>,
  idToken: string
): Promise<void> {
  if (typeof target.patchDoc === 'function') {
    await target.patchDoc(col, docId, partialData, idToken);
    return;
  }
  await target.setDoc(col, docId, fullFallback, idToken);
}

async function patchOrSetDocInTx(
  tx: Pick<TeacherInvitationTxContext, 'patchDoc' | 'setDoc'>,
  col: string,
  docId: string,
  partialData: Record<string, any>,
  fullFallback: Record<string, any>
): Promise<void> {
  if (typeof tx.patchDoc === 'function') {
    await tx.patchDoc(col, docId, partialData);
    return;
  }
  await tx.setDoc(col, docId, fullFallback);
}

function respondQuizRouteError(
  res: Response,
  err: any,
  context: { route: string; uid?: string; quizId?: string; taskId?: string },
  fallbackCode: string,
  fallbackMessage: string
): void {
  const rawMessage = cleanStr(err?.message);
  const isPermissionError =
    /\(403\)|PERMISSION_DENIED|Missing or insufficient permissions/i.test(rawMessage);
  const status = isPermissionError ? 403 : 500;
  console.error('[QuizAPI Error]', {
    route: context.route,
    uid: context.uid || '',
    quizId: context.quizId || '',
    taskId: context.taskId || '',
    status,
    code: fallbackCode,
    message: rawMessage || fallbackMessage,
  });
  res.status(status).json({
    error: rawMessage || fallbackMessage,
    code: isPermissionError ? 'FIRESTORE_PERMISSION_DENIED' : fallbackCode,
  });
}

function isMasterAdminUser(caller: QuizVerifiedCaller, userDoc: Record<string, any> | null): boolean {
  if (isMasterAdminEmailPolicy(caller.email)) return true;
  if (userDoc?.role === 'master_admin') return true;
  if (Array.isArray(userDoc?.roles) && userDoc.roles.includes('master_admin')) return true;
  return false;
}

function isUserActiveTeacher(userDoc: Record<string, any> | null): boolean {
  if (!userDoc) return false;
  if (userDoc.status === 'suspended') return false;
  if (userDoc.teacherStatus === 'revoked') return false;
  return userDoc.role === 'teacher' && userDoc.teacherStatus === 'active';
}

function isTeacherOwningActiveAssignment(
  assignment: Record<string, any> | null,
  caller: QuizVerifiedCaller
): boolean {
  if (!assignment) return false;
  if (assignment.status !== 'active') return false;
  const tUid = cleanStr(assignment.teacherUid);
  if (tUid !== caller.uid) return false;
  return true;
}

async function resolveCallerProfile(
  db: QuizDbAdapter,
  caller: QuizVerifiedCaller
): Promise<Record<string, any> | null> {
  const byUid = await db.getDoc('users', caller.uid, caller.idToken);
  if (byUid) return { ...byUid, uid: cleanStr(byUid.uid) || caller.uid };
  if (caller.email) {
    const slug = caller.email.trim().toLowerCase().replace(/[@.]/g, '_');
    const bySlug = await db.getDoc('users', slug, caller.idToken);
    if (bySlug) return { ...bySlug, uid: cleanStr(bySlug.uid) || caller.uid };
  }
  return null;
}

async function resolveActiveTeacherAssignments(
  db: QuizDbAdapter,
  caller: QuizVerifiedCaller
): Promise<Array<{ id: string; data: SubjectTeacherAssignment }>> {
  const scoped = await queryDocsWithFallback(
    db,
    'subjectTeacherAssignments',
    [{ field: 'teacherUid', op: 'EQUAL', value: caller.uid }],
    caller.idToken,
    500
  );
  return scoped
    .filter((doc) => isTeacherOwningActiveAssignment(doc.data, caller))
    .map((doc) => ({
      id: doc.id,
      data: { ...(doc.data as SubjectTeacherAssignment), id: doc.id },
    }));
}

async function verifyTeacherQuizAuthority(params: {
  db: QuizDbAdapter;
  caller: QuizVerifiedCaller;
  quiz: QuizRecord;
  allowAdminRead?: boolean;
}): Promise<
  | { ok: true; userDoc: Record<string, any>; isAdmin: boolean }
  | { ok: false; status: number; code: string; error: string }
> {
  const { db, caller, quiz, allowAdminRead } = params;
  const userDoc = await resolveCallerProfile(db, caller);
  const admin = isMasterAdminUser(caller, userDoc);

  if (allowAdminRead && admin) {
    return { ok: true, userDoc: userDoc || { uid: caller.uid, name: 'Master Admin' }, isAdmin: true };
  }

  if (!isUserActiveTeacher(userDoc)) {
    return {
      ok: false,
      status: 403,
      code: 'TEACHER_UNAUTHORIZED',
      error: 'Active teacher authorization is required for this operation.',
    };
  }

  if (quiz.createdByTeacherUid !== caller.uid) {
    return {
      ok: false,
      status: 403,
      code: 'QUIZ_OWNERSHIP_REQUIRED',
      error: 'Only the owning teacher can access or modify this quiz.',
    };
  }

  // Verify teacher STILL holds an active assignment for the exact section-subject offering
  const assignments = await resolveActiveTeacherAssignments(db, caller);
  const matching = assignments.find((a) => {
    if (quiz.teacherAssignmentId && a.id === quiz.teacherAssignmentId) return true;
    const sameSubject =
      cleanStr(a.data.subjectId) === cleanStr(quiz.sectionSubjectId) ||
      cleanStr(a.data.subjectId) === cleanStr(quiz.subjectId);
    if (!sameSubject) return false;
    if (quiz.sectionId && a.data.sectionId) {
      return cleanStr(a.data.sectionId) === cleanStr(quiz.sectionId);
    }
    return normalizeAcademicKey(a.data.assignedClass) === normalizeAcademicKey(quiz.assignedClass);
  });

  if (!matching) {
    return {
      ok: false,
      status: 403,
      code: 'ASSIGNMENT_REVOKED',
      error:
        'Your active teaching assignment for this section-subject offering is no longer active. Contact administration.',
    };
  }

  return { ok: true, userDoc: userDoc!, isAdmin: false };
}

interface ResolvedEligibleStudent {
  studentUid: string;
  enrollmentId: string;
  studentName: string;
  rollNumber: string;
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  academicSession: string | null;
  gender: StudentGender;
  isCR: boolean;
  isGR: boolean;
}

async function resolveEligibleSectionStudents(params: {
  db: QuizDbAdapter;
  idToken: string;
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  academicSession?: string | null;
}): Promise<ResolvedEligibleStudent[]> {
  const { db, idToken, classId, className, sectionId, sectionName, assignedClass, academicSession } =
    params;

  const [enrollments, users] = await Promise.all([
    db.listDocs('studentEnrollments', idToken, 2000).catch(() => []),
    db.listDocs('users', idToken, 2000).catch(() => []),
  ]);

  const userByUid = new Map<string, Record<string, any>>();
  for (const u of users) {
    const uid = cleanStr(u.data.uid || u.id);
    if (uid) userByUid.set(uid, { ...u.data, uid });
  }

  const targetSectionId = cleanStr(sectionId);
  const targetAssignedClassKey = normalizeAcademicKey(
    assignedClass || formatSectionDisplayLabel(className, sectionName)
  );
  const targetSessionKey = normalizeAcademicKey(academicSession || '');

  const eligibleByUid = new Map<string, ResolvedEligibleStudent>();

  // 1. Authoritative StudentEnrollment records first
  for (const enrDoc of enrollments) {
    const e = enrDoc.data;
    if (e.status !== 'active') continue;
    if (e.registrationStatus && e.registrationStatus !== 'approved') continue;

    const studentUid = cleanStr(e.studentUid);
    if (!studentUid) continue;

    const sectionMatches = targetSectionId
      ? cleanStr(e.sectionId) === targetSectionId
      : normalizeAcademicKey(e.assignedClass) === targetAssignedClassKey;
    if (!sectionMatches) continue;

    if (
      targetSessionKey &&
      e.academicSession &&
      normalizeAcademicKey(e.academicSession) !== targetSessionKey
    ) {
      continue;
    }

    const userProfile = userByUid.get(studentUid) || null;
    if (userProfile) {
      if (userProfile.status === 'suspended') continue;
      if (userProfile.role === 'teacher' || userProfile.role === 'master_admin') continue;
      if (userProfile.teacherStatus === 'active' || userProfile.teacherStatus === 'revoked') continue;
    }

    const resolvedName =
      cleanStr(userProfile?.name) || cleanStr(e.studentName) || 'Enrolled Student';
    const resolvedRoll =
      cleanStr(userProfile?.studentId) ||
      cleanStr(e.studentId) ||
      cleanStr(userProfile?.id) ||
      studentUid.slice(0, 10);

    eligibleByUid.set(studentUid, {
      studentUid,
      enrollmentId: enrDoc.id,
      studentName: resolvedName,
      rollNumber: resolvedRoll,
      classId: cleanStr(e.classId) || classId,
      className: cleanStr(e.className) || className,
      sectionId: cleanStr(e.sectionId) || sectionId,
      sectionName: cleanStr(e.sectionName) || sectionName,
      assignedClass:
        cleanStr(e.assignedClass) || assignedClass || formatSectionDisplayLabel(className, sectionName),
      academicSession: cleanStr(e.academicSession) || academicSession || null,
      gender: normalizeStudentGender(userProfile?.gender ?? e.gender),
      isCR: Boolean(userProfile && isUserCR(userProfile as AdminUser)),
      isGR: Boolean(userProfile && isUserGR(userProfile as AdminUser)),
    });
  }

  // 2. Fallback for legacy enrolled students present in `users` with exact sectionId/assignedClass (ONLY if not already captured by active/inactive enrollment)
  const anyEnrollmentByUid = new Map<string, Record<string, any>>();
  for (const enrDoc of enrollments) {
    const uid = cleanStr(enrDoc.data.studentUid);
    if (!uid) continue;
    if (!anyEnrollmentByUid.has(uid) || enrDoc.data.status === 'active') {
      anyEnrollmentByUid.set(uid, enrDoc.data);
    }
  }

  for (const [uid, u] of userByUid.entries()) {
    if (eligibleByUid.has(uid)) continue;
    if (u.status === 'suspended' || u.status === 'pending') continue;
    if (u.role === 'teacher' || u.role === 'master_admin') continue;
    if (u.teacherStatus === 'active' || u.teacherStatus === 'revoked') continue;

    // If the student already has an authoritative enrollment record (e.g., transferred elsewhere or inactive), obey it!
    if (anyEnrollmentByUid.has(uid)) continue;

    const matchesBySectionId = targetSectionId && cleanStr(u.sectionId) === targetSectionId;
    const matchesByAssignedClass =
      !cleanStr(u.sectionId) &&
      targetAssignedClassKey &&
      normalizeAcademicKey(u.assignedClass) === targetAssignedClassKey;

    if (!matchesBySectionId && !matchesByAssignedClass) continue;

    eligibleByUid.set(uid, {
      studentUid: uid,
      enrollmentId: cleanStr(u.enrollmentId) || `legacy_${uid}`,
      studentName: cleanStr(u.name) || 'Enrolled Student',
      rollNumber: cleanStr(u.studentId) || cleanStr(u.id) || uid.slice(0, 10),
      classId: cleanStr(u.classId) || classId,
      className: cleanStr(u.className) || className,
      sectionId: cleanStr(u.sectionId) || sectionId,
      sectionName: cleanStr(u.sectionName) || sectionName,
      assignedClass:
        cleanStr(u.assignedClass) || assignedClass || formatSectionDisplayLabel(className, sectionName),
      academicSession: cleanStr(u.academicSession) || academicSession || null,
      gender: normalizeStudentGender(u.gender),
      isCR: isUserCR(u as AdminUser),
      isGR: isUserGR(u as AdminUser),
    });
  }

  return [...eligibleByUid.values()].sort((a, b) => {
    const rollCmp = a.rollNumber.localeCompare(b.rollNumber, undefined, {
      numeric: true,
      sensitivity: 'base',
    });
    if (rollCmp !== 0) return rollCmp;
    return a.studentName.localeCompare(b.studentName, undefined, { sensitivity: 'base' });
  });
}

async function writeQuizAuditEvent(
  db: QuizDbAdapter,
  idToken: string,
  event: Omit<QuizAuditEvent, 'id'>
): Promise<string> {
  const id = makeId('qaud');
  await db.setDoc(`quizzes/${event.quizId}/auditEvents`, id, { ...event, id }, idToken);
  return id;
}

async function writeQuizAuditEventInTx(
  tx: TeacherInvitationTxContext,
  event: Omit<QuizAuditEvent, 'id'>
): Promise<string> {
  const id = makeId('qaud');
  await tx.setDoc(`quizzes/${event.quizId}/auditEvents`, id, { ...event, id });
  return id;
}

async function expireStaleTaskIfNeeded(params: {
  db: QuizDbAdapter;
  idToken: string;
  quiz: QuizRecord;
  nowMs: number;
}): Promise<{ quiz: QuizRecord; activeTask: QuizMarkEntryTask | null }> {
  const { db, idToken, quiz, nowMs } = params;
  if (!quiz.currentMarkEntryTaskId) {
    return { quiz, activeTask: null };
  }

  const rawTask = await db.getDoc('quizMarkEntryTasks', quiz.currentMarkEntryTaskId, idToken);
  if (!rawTask) {
    return { quiz, activeTask: null };
  }

  const task = { ...(rawTask as QuizMarkEntryTask), id: quiz.currentMarkEntryTaskId };
  if ((task.status === 'assigned' || task.status === 'in_progress') && task.expiresAtMs <= nowMs) {
    const nowIso = new Date(nowMs).toISOString();
    const expiredTask: QuizMarkEntryTask = {
      ...task,
      status: 'expired',
      updatedAt: nowIso,
    };
    const updatedQuiz: QuizRecord = {
      ...quiz,
      currentAssistantStatus: 'expired',
      updatedAt: nowIso,
    };
    try {
      await patchOrSetDoc(
        db,
        'quizMarkEntryTasks',
        task.id,
        { status: 'expired', updatedAt: nowIso },
        expiredTask,
        idToken
      );
      await patchOrSetDoc(
        db,
        'quizzes',
        quiz.id,
        { currentAssistantStatus: 'expired', updatedAt: nowIso },
        updatedQuiz,
        idToken
      );
      await writeQuizAuditEvent(db, idToken, {
        quizId: quiz.id,
        eventType: 'assistant_task_expired',
        actorUid: 'system',
        actorName: 'System Expiry Guard',
        actorType: 'system',
        affectedStudentUid: task.helperUid,
        affectedStudentName: task.helperName,
        taskId: task.id,
        details: `Temporary mark-entry access for ${task.helperName} expired automatically.`,
        revision: quiz.resultRevision,
        createdAt: nowIso,
      });
    } catch {
      // Tolerate minor clock skew between server nowMs and Firestore request.time without unmasking expiry state
    }
    return { quiz: updatedQuiz, activeTask: expiredTask };
  }

  return { quiz, activeTask: task };
}

export function createQuizRouter(deps: QuizRouterDeps) {
  const router = express.Router();
  const getNow = deps.now || (() => Date.now());

  // -------------------------------------------------------------------------
  // 1. STUDENT PORTAL: Get Active Temporary Quiz Mark-Entry Tasks for Caller
  // -------------------------------------------------------------------------
  router.get('/student/active-tasks', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const nowMs = getNow();
      const scopedTasks = await queryDocsWithFallback(
        deps.db,
        'quizMarkEntryTasks',
        [{ field: 'helperUid', op: 'EQUAL', value: caller.uid }],
        caller.idToken,
        500
      );
      const myTasks = scopedTasks
        .filter((d) => cleanStr(d.data.helperUid) === caller.uid)
        .map((d) => ({ ...(d.data as QuizMarkEntryTask), id: d.id }));

      const activeTasks: QuizMarkEntryTask[] = [];
      for (const task of myTasks) {
        if (task.status !== 'assigned' && task.status !== 'in_progress') continue;

        const rawQuiz = await deps.db.getDoc('quizzes', task.quizId, caller.idToken);
        if (!rawQuiz) continue;
        const quiz = { ...(rawQuiz as QuizRecord), id: task.quizId };

        // Check expiry server-side
        if (task.expiresAtMs <= nowMs) {
          await expireStaleTaskIfNeeded({
            db: deps.db,
            idToken: caller.idToken,
            quiz,
            nowMs,
          });
          continue;
        }

        // Only expose if this task is still the quiz's current task and quiz is accepting mark entry
        if (
          quiz.currentMarkEntryTaskId !== task.id ||
          quiz.status === 'finalized' ||
          quiz.status === 'finalizing'
        ) {
          continue;
        }

        activeTasks.push(task);
      }

      activeTasks.sort((a, b) => b.assignedAt.localeCompare(a.assignedAt));
      res.json({ tasks: activeTasks });
    } catch (err: any) {
      respondQuizRouteError(
        res,
        err,
        { route: 'GET /student/active-tasks', uid: caller.uid },
        'LOAD_TASKS_FAILED',
        'Failed to load active quiz mark-entry tasks.'
      );
    }
  });

  // -------------------------------------------------------------------------
  // 2. TEACHER: List Owned Quizzes (Optionally Filtered by Active Assignment)
  // -------------------------------------------------------------------------
  router.get('/', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const userDoc = await resolveCallerProfile(deps.db, caller);
      if (!isUserActiveTeacher(userDoc)) {
        res.status(403).json({
          error: 'Active teacher authorization is required.',
          code: 'TEACHER_UNAUTHORIZED',
        });
        return;
      }

      const activeAssignments = await resolveActiveTeacherAssignments(deps.db, caller);
      const activeAssignmentIds = new Set(activeAssignments.map((a) => a.id));
      const activeSubjectKeys = new Set(
        activeAssignments.map(
          (a) => `${cleanStr(a.data.subjectId)}::${cleanStr(a.data.sectionId) || normalizeAcademicKey(a.data.assignedClass)}`
        )
      );

      const requestedAssignmentId = cleanStr(req.query.assignmentId);
      const requestedSectionSubjectId = cleanStr(req.query.sectionSubjectId);

      // Query strictly by createdByTeacherUid == caller.uid so Firestore Security Rules
      // static query analyzer approves the list query cleanly (never unfiltered listDocs('quizzes')).
      const ownedDocs = await queryDocsWithFallback(
        deps.db,
        'quizzes',
        [{ field: 'createdByTeacherUid', op: 'EQUAL', value: caller.uid }],
        caller.idToken,
        500
      );
      const nowMs = getNow();
      const owned: QuizRecord[] = [];

      for (const docItem of ownedDocs) {
        const q = { ...(docItem.data as QuizRecord), id: docItem.id };
        if (q.createdByTeacherUid !== caller.uid) continue;

        const scopeKey = `${cleanStr(q.sectionSubjectId || q.subjectId)}::${
          cleanStr(q.sectionId) || normalizeAcademicKey(q.assignedClass)
        }`;
        const hasActiveScope =
          activeAssignmentIds.has(q.teacherAssignmentId) || activeSubjectKeys.has(scopeKey);
        if (!hasActiveScope) continue;

        if (
          requestedAssignmentId &&
          q.teacherAssignmentId !== requestedAssignmentId &&
          (!requestedSectionSubjectId || q.sectionSubjectId !== requestedSectionSubjectId)
        ) {
          continue;
        }
        if (
          !requestedAssignmentId &&
          requestedSectionSubjectId &&
          q.sectionSubjectId !== requestedSectionSubjectId
        ) {
          continue;
        }

        const synced = await expireStaleTaskIfNeeded({
          db: deps.db,
          idToken: caller.idToken,
          quiz: q,
          nowMs,
        });
        owned.push(synced.quiz);
      }

      owned.sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
      res.json({ quizzes: owned });
    } catch (err: any) {
      respondQuizRouteError(
        res,
        err,
        { route: 'GET /', uid: caller.uid },
        'LIST_QUIZZES_FAILED',
        'Failed to load quizzes.'
      );
    }
  });

  // -------------------------------------------------------------------------
  // 3. TEACHER: Create New Quiz + Initialize Exact-Section Roster Snapshot
  // -------------------------------------------------------------------------
  router.post('/', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const userDoc = await resolveCallerProfile(deps.db, caller);
      if (!isUserActiveTeacher(userDoc)) {
        res.status(403).json({
          error: 'Active teacher authorization is required to create a quiz.',
          code: 'TEACHER_UNAUTHORIZED',
        });
        return;
      }

      const nowMs = getNow();
      const validation = validateQuizDraftInput(req.body || {}, nowMs);
      if (!validation.ok) {
        res.status(400).json({ error: validation.error, code: 'INVALID_QUIZ_INPUT' });
        return;
      }

      const teacherAssignmentId = cleanStr(req.body?.teacherAssignmentId);
      const requestedSubjectId = cleanStr(req.body?.sectionSubjectId || req.body?.subjectId);
      if (!teacherAssignmentId && !requestedSubjectId) {
        res.status(400).json({
          error: 'An active teacher section-subject assignment is required.',
          code: 'ASSIGNMENT_REQUIRED',
        });
        return;
      }

      // Server-authoritative resolution of the teacher's active assignment (never trust client class/section IDs)
      const activeAssignments = await resolveActiveTeacherAssignments(deps.db, caller);
      const assignmentWrap = activeAssignments.find((a) =>
        teacherAssignmentId
          ? a.id === teacherAssignmentId
          : cleanStr(a.data.subjectId) === requestedSubjectId
      );

      if (!assignmentWrap) {
        res.status(403).json({
          error:
            'You are not currently assigned to this section-subject offering. Refresh your active assignments.',
          code: 'ASSIGNMENT_UNAUTHORIZED',
        });
        return;
      }

      const assignment = assignmentWrap.data;
      const offeringDoc = await deps.db.getDoc('subjects', assignment.subjectId, caller.idToken);
      if (
        offeringDoc &&
        (offeringDoc.isArchived === true ||
          offeringDoc.status === 'Archived' ||
          offeringDoc.offeringStatus === 'archived')
      ) {
        res.status(409).json({
          error: 'Cannot create a quiz for an archived subject offering.',
          code: 'OFFERING_ARCHIVED',
        });
        return;
      }

      const classId = cleanStr(offeringDoc?.classId || assignment.classId);
      const className = cleanStr(offeringDoc?.className || assignment.className);
      const sectionId = cleanStr(offeringDoc?.sectionId || assignment.sectionId);
      const sectionName = cleanStr(offeringDoc?.sectionName || assignment.sectionName);
      const assignedClass =
        cleanStr(offeringDoc?.assignedClass || assignment.assignedClass) ||
        formatSectionDisplayLabel(className, sectionName);
      const academicSession =
        cleanStr(offeringDoc?.academicSession || assignment.academicSession) || null;
      const subjectName = cleanStr(offeringDoc?.name || assignment.subjectName);
      const subjectCode = cleanStr(offeringDoc?.code || assignment.subjectCode);
      const catalogSubjectId =
        cleanStr(offeringDoc?.catalogSubjectId || assignment.catalogSubjectId) || null;

      if (sectionId) {
        const secDoc = await deps.db.getDoc('sections', sectionId, caller.idToken);
        if (secDoc && classId && cleanStr(secDoc.classId) !== classId) {
          res.status(409).json({
            error: 'Academic class-section hierarchy integrity mismatch.',
            code: 'SECTION_MISMATCH',
          });
          return;
        }
      }

      // Resolve eligible currently enrolled students for this exact section
      const eligibleStudents = await resolveEligibleSectionStudents({
        db: deps.db,
        idToken: caller.idToken,
        classId,
        className,
        sectionId,
        sectionName,
        assignedClass,
        academicSession,
      });

      const nowIso = new Date(nowMs).toISOString();
      const quizId = makeId('quiz');
      const teacherName = cleanStr(userDoc?.name || assignment.teacherName || caller.email);

      const initialQuiz: QuizRecord = {
        id: quizId,
        institutionId: cleanStr(offeringDoc?.institutionId || assignment.institutionId) || QUIZ_INSTITUTION_ID,
        institutionName:
          cleanStr(offeringDoc?.institutionName || assignment.institutionName) || QUIZ_INSTITUTION_NAME,
        createdByTeacherUid: caller.uid,
        createdByTeacherName: teacherName,
        createdByTeacherEmail: caller.email,
        teacherAssignmentId: assignment.id,
        sectionSubjectId: assignment.subjectId,
        catalogSubjectId,
        subjectId: assignment.subjectId,
        subjectName,
        subjectCode,
        classId,
        className: className || assignedClass,
        sectionId,
        sectionName: sectionName || assignedClass,
        assignedClass,
        academicSession,
        quizName: validation.value.quizName,
        quizNumber: validation.value.quizNumber,
        questionCount: validation.value.questionCount,
        totalMarks: validation.value.totalMarks,
        quizDate: validation.value.quizDate,
        status: 'draft',
        rosterStatus: 'initializing',
        rosterCount: eligibleStudents.length,
        enteredCount: 0,
        blankCount: eligibleStudents.length,
        autoZeroCount: 0,
        rosterVersion: 1,
        currentMarkEntryTaskId: null,
        currentAssistantUid: null,
        currentAssistantName: null,
        currentAssistantRollNumber: null,
        currentAssistantStatus: null,
        currentAssistantExpiresAt: null,
        currentAssistantExpiresAtMs: null,
        lastAssistantSubmittedAt: null,
        resultRevision: 0,
        finalizedAt: null,
        finalizedByUid: null,
        finalizedByName: null,
        reopenedAt: null,
        reopenedByUid: null,
        reopenedReason: null,
        finalizationHistory: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      // Write parent quiz in initializing state first
      await deps.db.setDoc('quizzes', quizId, initialQuiz, caller.idToken);

      // Initialize immutable-identity student result rows (strictly keyed by studentUid)
      const createdRows: QuizStudentResult[] = [];
      for (const st of eligibleStudents) {
        const row: QuizStudentResult = {
          studentUid: st.studentUid,
          enrollmentId: st.enrollmentId,
          studentNameSnapshot: st.studentName,
          rollNumberSnapshot: st.rollNumber,
          gender: st.gender,
          classId: st.classId,
          sectionId: st.sectionId,
          academicSession: st.academicSession,
          obtainedMarks: null,
          entryStatus: 'blank',
          entrySource: 'none',
          enteredByUid: null,
          enteredByName: null,
          version: 1,
          automaticallyZeroed: false,
          zeroReason: null,
          finalizedAt: null,
          finalizationRevision: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await deps.db.setDoc(`quizzes/${quizId}/students`, st.studentUid, row, caller.idToken);
        createdRows.push(row);
      }

      // Mark rosterStatus ready only after all student snapshot rows are written
      const readyQuiz: QuizRecord = {
        ...initialQuiz,
        rosterStatus: 'ready',
        updatedAt: new Date(getNow()).toISOString(),
      };
      await deps.db.setDoc('quizzes', quizId, readyQuiz, caller.idToken);

      await writeQuizAuditEvent(deps.db, caller.idToken, {
        quizId,
        eventType: 'quiz_created',
        actorUid: caller.uid,
        actorName: teacherName,
        actorType: 'teacher',
        newValue: {
          quizName: readyQuiz.quizName,
          quizNumber: readyQuiz.quizNumber,
          questionCount: readyQuiz.questionCount,
          totalMarks: readyQuiz.totalMarks,
          rosterCount: readyQuiz.rosterCount,
        },
        details: `Created quiz "${readyQuiz.quizName}" (${readyQuiz.totalMarks} marks) for ${readyQuiz.assignedClass} — ${readyQuiz.subjectName} with ${readyQuiz.rosterCount} enrolled students.`,
        revision: 0,
        createdAt: readyQuiz.updatedAt,
      });

      res.status(201).json({
        quiz: readyQuiz,
        students: sortQuizStudentRows(createdRows),
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to create quiz.',
        code: 'CREATE_QUIZ_FAILED',
      });
    }
  });

  // -------------------------------------------------------------------------
  // 4. TEACHER OR AUTHORIZED HELPER: Get Quiz Detail + Roster + Task
  // -------------------------------------------------------------------------
  router.get('/:quizId', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }

      const nowMs = getNow();
      const baseQuiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };
      const { quiz, activeTask } = await expireStaleTaskIfNeeded({
        db: deps.db,
        idToken: caller.idToken,
        quiz: baseQuiz,
        nowMs,
      });

      // Path A: Owning Teacher (or Master Admin)
      const teacherAuth = await verifyTeacherQuizAuthority({
        db: deps.db,
        caller,
        quiz,
        allowAdminRead: true,
      });

      if (teacherAuth.ok) {
        const studentDocs = await deps.db.listDocs(`quizzes/${quizId}/students`, caller.idToken, 2000);
        const rawStudents = studentDocs.map((d) => hydrateQuizStudentRow(d.id, d.data));
        // Hydrate gender from authoritative users collection for any legacy quiz rows missing gender
        const missingGenderUids = rawStudents
          .filter((r) => !r.gender)
          .map((r) => r.studentUid);
        const genderByUid = new Map<string, StudentGender>();
        if (missingGenderUids.length > 0) {
          const allUsers = await deps.db.listDocs('users', caller.idToken, 2000).catch(() => []);
          for (const u of allUsers) {
            const uid = cleanStr(u.data?.uid || u.id);
            if (uid) genderByUid.set(uid, normalizeStudentGender(u.data?.gender));
          }
        }
        const students = sortQuizStudentRows(
          rawStudents.map((r) => ({
            ...r,
            gender: r.gender || genderByUid.get(r.studentUid) || 'male',
          }))
        );
        const summary = computeQuizSummaryStats(students, quiz.totalMarks);
        res.json({
          actorRole: teacherAuth.isAdmin ? 'admin' : 'teacher',
          quiz,
          students,
          activeTask,
          summary,
        });
        return;
      }

      // Path B: Active, Non-Expired, Non-Revoked Temporary Student Assistant
      if (
        activeTask &&
        activeTask.helperUid === caller.uid &&
        isTaskEffectivelyActive(activeTask, nowMs) &&
        quiz.status !== 'finalized' &&
        quiz.status !== 'finalizing'
      ) {
        const studentDocs = await deps.db.listDocs(`quizzes/${quizId}/students`, caller.idToken, 2000);
        // Strip non-essential fields for assistant privacy
        const restrictedStudents = sortQuizStudentRows(
          studentDocs.map((d) => {
            const r = hydrateQuizStudentRow(d.id, d.data);
            return {
              studentUid: d.id,
              enrollmentId: r.enrollmentId,
              studentNameSnapshot: r.studentNameSnapshot,
              rollNumberSnapshot: r.rollNumberSnapshot,
              classId: r.classId,
              sectionId: r.sectionId,
              obtainedMarks: r.obtainedMarks,
              entryStatus: r.entryStatus,
              entrySource: r.entrySource,
              version: r.version,
              automaticallyZeroed: r.automaticallyZeroed,
              isOwnRow: d.id === caller.uid,
              isTeacherLocked: r.entrySource === 'teacher' && r.entryStatus !== 'blank',
            };
          })
        );

        res.json({
          actorRole: 'assistant',
          quiz: {
            id: quiz.id,
            quizName: quiz.quizName,
            quizNumber: quiz.quizNumber,
            questionCount: quiz.questionCount,
            totalMarks: quiz.totalMarks,
            quizDate: quiz.quizDate,
            className: quiz.className,
            sectionName: quiz.sectionName,
            assignedClass: quiz.assignedClass,
            subjectName: quiz.subjectName,
            subjectCode: quiz.subjectCode,
            createdByTeacherName: quiz.createdByTeacherName,
            status: quiz.status,
            rosterCount: quiz.rosterCount,
            enteredCount: quiz.enteredCount,
            blankCount: quiz.blankCount,
          },
          students: restrictedStudents,
          activeTask,
        });
        return;
      }

      res.status(403).json({
        error: 'You are not authorized to access this quiz.',
        code: 'QUIZ_ACCESS_DENIED',
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to load quiz details.',
        code: 'GET_QUIZ_FAILED',
      });
    }
  });

  // -------------------------------------------------------------------------
  // 5. TEACHER: Edit Non-Finalized Quiz Metadata (updateQuizDraft)
  // -------------------------------------------------------------------------
  router.patch('/:quizId', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }
      const quiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };

      const authCheck = await verifyTeacherQuizAuthority({ db: deps.db, caller, quiz });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }

      if (quiz.status === 'finalized' || quiz.status === 'finalizing') {
        res.status(409).json({
          error: 'Reopen the finalized quiz before editing quiz details.',
          code: 'QUIZ_FINALIZED_READONLY',
        });
        return;
      }

      const nowMs = getNow();
      const validation = validateQuizDraftInput(
        {
          quizName: req.body?.quizName ?? quiz.quizName,
          quizNumber:
            req.body && 'quizNumber' in req.body ? req.body.quizNumber : quiz.quizNumber,
          questionCount:
            req.body && 'questionCount' in req.body ? req.body.questionCount : quiz.questionCount,
          totalMarks: req.body?.totalMarks ?? quiz.totalMarks,
          quizDate: req.body?.quizDate ?? quiz.quizDate,
        },
        nowMs
      );
      if (!validation.ok) {
        res.status(400).json({ error: validation.error, code: 'INVALID_QUIZ_INPUT' });
        return;
      }

      // Ensure lowered totalMarks does not invalidate already-entered marks
      if (validation.value.totalMarks < quiz.totalMarks) {
        const studentDocs = await deps.db.listDocs(`quizzes/${quizId}/students`, caller.idToken, 2000);
        const offending = studentDocs.find(
          (d) =>
            typeof d.data.obtainedMarks === 'number' &&
            d.data.obtainedMarks > validation.value.totalMarks
        );
        if (offending) {
          res.status(409).json({
            error: `Cannot reduce total marks to ${validation.value.totalMarks} because ${offending.data.studentNameSnapshot} already has ${offending.data.obtainedMarks} marks.`,
            code: 'MARKS_EXCEED_NEW_TOTAL',
          });
          return;
        }
      }

      const nowIso = new Date(nowMs).toISOString();
      const updatedQuiz: QuizRecord = {
        ...quiz,
        quizName: validation.value.quizName,
        quizNumber: validation.value.quizNumber,
        questionCount: validation.value.questionCount,
        totalMarks: validation.value.totalMarks,
        quizDate: validation.value.quizDate,
        updatedAt: nowIso,
      };
      await deps.db.setDoc('quizzes', quizId, updatedQuiz, caller.idToken);

      // Keep active task display snapshot synchronized if an assistant task is currently active
      if (quiz.currentMarkEntryTaskId) {
        const rawTask = await deps.db.getDoc('quizMarkEntryTasks', quiz.currentMarkEntryTaskId, caller.idToken);
        if (rawTask && (rawTask.status === 'assigned' || rawTask.status === 'in_progress')) {
          await deps.db.setDoc(
            'quizMarkEntryTasks',
            quiz.currentMarkEntryTaskId,
            {
              ...rawTask,
              quizName: updatedQuiz.quizName,
              quizNumber: updatedQuiz.quizNumber,
              totalMarks: updatedQuiz.totalMarks,
              quizDate: updatedQuiz.quizDate,
              updatedAt: nowIso,
            },
            caller.idToken
          );
        }
      }

      await writeQuizAuditEvent(deps.db, caller.idToken, {
        quizId,
        eventType: 'quiz_edited',
        actorUid: caller.uid,
        actorName: cleanStr(authCheck.userDoc.name || quiz.createdByTeacherName),
        actorType: 'teacher',
        previousValue: {
          quizName: quiz.quizName,
          quizNumber: quiz.quizNumber,
          questionCount: quiz.questionCount,
          totalMarks: quiz.totalMarks,
          quizDate: quiz.quizDate,
        },
        newValue: validation.value,
        details: `Updated quiz metadata for "${updatedQuiz.quizName}".`,
        revision: quiz.resultRevision,
        createdAt: nowIso,
      });

      res.json({ quiz: updatedQuiz });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to update quiz.',
        code: 'UPDATE_QUIZ_FAILED',
      });
    }
  });

  // -------------------------------------------------------------------------
  // 6. TEACHER: Controlled Pre-Finalization Roster Refresh (Adds Eligible Newly Enrolled Students)
  // -------------------------------------------------------------------------
  router.post('/:quizId/refresh-roster', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }
      const quiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };

      const authCheck = await verifyTeacherQuizAuthority({ db: deps.db, caller, quiz });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }
      if (quiz.status === 'finalized' || quiz.status === 'finalizing') {
        res.status(409).json({
          error: 'Cannot refresh roster while quiz is finalized.',
          code: 'QUIZ_FINALIZED_READONLY',
        });
        return;
      }

      const existingDocs = await deps.db.listDocs(`quizzes/${quizId}/students`, caller.idToken, 2000);
      const existingByUid = new Map(
        existingDocs.map((d) => [d.id, hydrateQuizStudentRow(d.id, d.data)])
      );

      const eligible = await resolveEligibleSectionStudents({
        db: deps.db,
        idToken: caller.idToken,
        classId: quiz.classId,
        className: quiz.className,
        sectionId: quiz.sectionId,
        sectionName: quiz.sectionName,
        assignedClass: quiz.assignedClass,
        academicSession: quiz.academicSession,
      });

      const nowIso = new Date(getNow()).toISOString();
      const addedUids: string[] = [];

      for (const st of eligible) {
        if (existingByUid.has(st.studentUid)) continue;
        const newRow: QuizStudentResult = {
          studentUid: st.studentUid,
          enrollmentId: st.enrollmentId,
          studentNameSnapshot: st.studentName,
          rollNumberSnapshot: st.rollNumber,
          gender: st.gender,
          classId: st.classId,
          sectionId: st.sectionId,
          academicSession: st.academicSession,
          obtainedMarks: null,
          entryStatus: 'blank',
          entrySource: 'none',
          enteredByUid: null,
          enteredByName: null,
          version: 1,
          automaticallyZeroed: false,
          zeroReason: null,
          finalizedAt: null,
          finalizationRevision: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await deps.db.setDoc(`quizzes/${quizId}/students`, st.studentUid, newRow, caller.idToken);
        existingByUid.set(st.studentUid, newRow);
        addedUids.push(st.studentUid);
      }

      const allRows = sortQuizStudentRows([...existingByUid.values()]);
      const stats = computeQuizSummaryStats(allRows, quiz.totalMarks);
      const updatedQuiz: QuizRecord = {
        ...quiz,
        rosterCount: stats.totalStudents,
        enteredCount: stats.enteredCount,
        blankCount: stats.blankCount,
        autoZeroCount: stats.autoZeroCount,
        rosterVersion: addedUids.length > 0 ? quiz.rosterVersion + 1 : quiz.rosterVersion,
        updatedAt: nowIso,
      };
      await deps.db.setDoc('quizzes', quizId, updatedQuiz, caller.idToken);

      if (addedUids.length > 0) {
        await writeQuizAuditEvent(deps.db, caller.idToken, {
          quizId,
          eventType: 'roster_refreshed',
          actorUid: caller.uid,
          actorName: cleanStr(authCheck.userDoc.name || quiz.createdByTeacherName),
          actorType: 'teacher',
          newValue: { addedCount: addedUids.length, addedUids },
          details: `Added ${addedUids.length} newly enrolled eligible student(s) to quiz roster snapshot.`,
          revision: quiz.resultRevision,
          createdAt: nowIso,
        });
      }

      res.json({
        quiz: updatedQuiz,
        students: allRows,
        addedCount: addedUids.length,
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to refresh quiz roster.',
        code: 'REFRESH_ROSTER_FAILED',
      });
    }
  });

  // -------------------------------------------------------------------------
  // 7. TEACHER: Save / Update Student Marks (Self-Managed & Concurrent-Safe)
  // -------------------------------------------------------------------------
  router.post('/:quizId/teacher-marks', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const entries: MarkEntryInputRow[] = Array.isArray(req.body?.entries) ? req.body.entries : [];
      if (entries.length === 0) {
        res.status(400).json({ error: 'At least one mark entry is required.', code: 'EMPTY_ENTRIES' });
        return;
      }

      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }
      const quiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };

      const authCheck = await verifyTeacherQuizAuthority({ db: deps.db, caller, quiz });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }

      if (quiz.status === 'finalized' || quiz.status === 'finalizing') {
        res.status(409).json({
          error: 'Quiz results are finalized. Reopen the quiz before editing marks.',
          code: 'QUIZ_FINALIZED_READONLY',
        });
        return;
      }

      if (quiz.rosterStatus !== 'ready') {
        res.status(409).json({
          error: 'Quiz roster snapshot is not ready yet.',
          code: 'ROSTER_NOT_READY',
        });
        return;
      }

      const teacherName = cleanStr(authCheck.userDoc.name || quiz.createdByTeacherName);

      const txResult = await deps.db.runTransaction(caller.idToken, async (tx) => {
        const studentDocs = await tx.listDocs(`quizzes/${quizId}/students`, 2000);
        const byUid = new Map<string, QuizStudentResult>(
          studentDocs.map((d) => [d.id, hydrateQuizStudentRow(d.id, d.data)])
        );

        const conflicts: MarkConflictDetail[] = [];
        const preparedWrites: Array<{
          previous: QuizStudentResult;
          next: QuizStudentResult;
        }> = [];
        const nowIso = new Date(getNow()).toISOString();

        for (const entry of entries) {
          const studentUid = cleanStr(entry.studentUid);
          const existing = byUid.get(studentUid);
          if (!existing) {
            return {
              errorStatus: 400,
              errorCode: 'STUDENT_NOT_IN_ROSTER',
              errorMessage: `Student "${studentUid}" is not part of this quiz roster.`,
            };
          }

          const valCheck = validateObtainedMark(entry.obtainedMarks, quiz.totalMarks);
          if (!valCheck.ok) {
            return {
              errorStatus: 400,
              errorCode: 'INVALID_MARKS',
              errorMessage: `${existing.studentNameSnapshot}: ${valCheck.error}`,
            };
          }

          const perm = evaluateMarkRowWritePermission({
            existing,
            actorType: 'teacher',
            actorUid: caller.uid,
            expectedVersion: entry.expectedVersion,
            forceOverwrite: Boolean(entry.forceOverwrite),
          });
          if (!perm.allowed) {
            conflicts.push(perm.conflict);
            continue;
          }

          const valueUnchanged =
            existing.obtainedMarks === valCheck.value &&
            existing.entryStatus === valCheck.entryStatus &&
            existing.entrySource === (valCheck.entryStatus === 'blank' ? 'none' : 'teacher');
          if (valueUnchanged) continue;

          const nextRow: QuizStudentResult = {
            ...existing,
            obtainedMarks: valCheck.value,
            entryStatus: valCheck.entryStatus,
            entrySource: valCheck.entryStatus === 'blank' ? 'none' : 'teacher',
            enteredByUid: valCheck.entryStatus === 'blank' ? null : caller.uid,
            enteredByName: valCheck.entryStatus === 'blank' ? null : teacherName,
            version: existing.version + 1,
            automaticallyZeroed: false,
            zeroReason: null,
            updatedAt: nowIso,
          };
          preparedWrites.push({ previous: existing, next: nextRow });
          byUid.set(studentUid, nextRow);
        }

        if (conflicts.length > 0) {
          return {
            errorStatus: 409,
            errorCode: 'VERSION_CONFLICT',
            errorMessage:
              'One or more student rows were updated since you loaded them. Review the latest values or confirm overwrite.',
            conflicts,
            latestStudents: sortQuizStudentRows([...byUid.values()]),
          };
        }

        for (const w of preparedWrites) {
          await patchOrSetDocInTx(
            tx,
            `quizzes/${quizId}/students`,
            w.next.studentUid,
            {
              obtainedMarks: w.next.obtainedMarks,
              entryStatus: w.next.entryStatus,
              entrySource: w.next.entrySource,
              enteredByUid: w.next.enteredByUid,
              enteredByName: w.next.enteredByName,
              version: w.next.version,
              automaticallyZeroed: w.next.automaticallyZeroed,
              zeroReason: w.next.zeroReason,
              updatedAt: w.next.updatedAt,
            },
            w.next
          );
        }

        const allRows = sortQuizStudentRows([...byUid.values()]);
        const stats = computeQuizSummaryStats(allRows, quiz.totalMarks);
        const nextStatus = deriveNonFinalizedQuizStatus(
          quiz.status,
          stats.enteredCount + stats.autoZeroCount,
          quiz.status === 'awaiting_review'
        );

        const updatedQuiz: QuizRecord = {
          ...quiz,
          status: nextStatus,
          rosterCount: stats.totalStudents,
          enteredCount: stats.enteredCount,
          blankCount: stats.blankCount,
          autoZeroCount: stats.autoZeroCount,
          updatedAt: nowIso,
        };
        await patchOrSetDocInTx(
          tx,
          'quizzes',
          quizId,
          {
            status: nextStatus,
            rosterCount: stats.totalStudents,
            enteredCount: stats.enteredCount,
            blankCount: stats.blankCount,
            autoZeroCount: stats.autoZeroCount,
            updatedAt: nowIso,
          },
          updatedQuiz
        );

        if (preparedWrites.length > 0) {
          const modifiedAssistantRows = preparedWrites.filter(
            (w) => w.previous.entrySource === 'assistant' || w.previous.entryStatus !== 'blank'
          );
          await writeQuizAuditEventInTx(tx, {
            quizId,
            eventType:
              modifiedAssistantRows.length > 0 ? 'teacher_mark_modified' : 'teacher_marks_saved',
            actorUid: caller.uid,
            actorName: teacherName,
            actorType: 'teacher',
            previousValue: preparedWrites.slice(0, 25).map((w) => ({
              studentUid: w.previous.studentUid,
              marks: w.previous.obtainedMarks,
              source: w.previous.entrySource,
            })),
            newValue: preparedWrites.slice(0, 25).map((w) => ({
              studentUid: w.next.studentUid,
              marks: w.next.obtainedMarks,
              status: w.next.entryStatus,
            })),
            details: `Teacher saved ${preparedWrites.length} student mark record(s).`,
            revision: quiz.resultRevision,
            createdAt: nowIso,
          });
        }

        return {
          ok: true as const,
          quiz: updatedQuiz,
          students: allRows,
          savedCount: preparedWrites.length,
          preparedWrites,
          nowIso,
        };
      });

      if (!('ok' in txResult) || !txResult.ok) {
        const errRes = txResult as {
          errorStatus: number;
          errorMessage: string;
          errorCode: string;
          conflicts?: MarkConflictDetail[];
          latestStudents?: QuizStudentResult[];
        };
        res.status(errRes.errorStatus).json({
          error: errRes.errorMessage,
          code: errRes.errorCode,
          conflicts: errRes.conflicts,
          students: errRes.latestStudents,
          latestStudents: errRes.latestStudents,
        });
        return;
      }

      res.json({
        quiz: txResult.quiz,
        students: txResult.students,
        savedCount: txResult.savedCount,
      });
    } catch (err: any) {
      respondQuizRouteError(
        res,
        err,
        { route: 'POST /:quizId/teacher-marks', uid: caller.uid, quizId: cleanStr(req.params.quizId) },
        'SAVE_TEACHER_MARKS_FAILED',
        'Failed to save teacher marks.'
      );
    }
  });

  // -------------------------------------------------------------------------
  // 8. TEACHER: Search Eligible Students of Exact Section for Assistant Assignment
  // -------------------------------------------------------------------------
  router.get('/:quizId/eligible-assistants', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }
      const quiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };

      const authCheck = await verifyTeacherQuizAuthority({ db: deps.db, caller, quiz });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }

      const eligible = await resolveEligibleSectionStudents({
        db: deps.db,
        idToken: caller.idToken,
        classId: quiz.classId,
        className: quiz.className,
        sectionId: quiz.sectionId,
        sectionName: quiz.sectionName,
        assignedClass: quiz.assignedClass,
        academicSession: quiz.academicSession,
      });

      const q = cleanStr(req.query.q).toLowerCase();
      const candidates: EligibleAssistantCandidate[] = eligible
        .filter((st) => {
          if (!q) return true;
          return (
            st.studentName.toLowerCase().includes(q) ||
            st.rollNumber.toLowerCase().includes(q) ||
            st.assignedClass.toLowerCase().includes(q)
          );
        })
        .map((st) => ({
          studentUid: st.studentUid,
          enrollmentId: st.enrollmentId,
          studentName: st.studentName,
          rollNumber: st.rollNumber,
          className: st.className,
          sectionName: st.sectionName,
          assignedClass: st.assignedClass,
          isCR: st.isCR,
          isGR: st.isGR,
          gender: st.gender,
        }));

      res.json({ candidates });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to load eligible student assistants.',
        code: 'LOAD_ASSISTANTS_FAILED',
      });
    }
  });

  // -------------------------------------------------------------------------
  // 9. TEACHER: Assign (or Replace) Temporary Student Mark-Entry Assistant
  // -------------------------------------------------------------------------
  router.post('/:quizId/assistant', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const helperUid = cleanStr(req.body?.helperUid);
      const replaceExisting = Boolean(req.body?.replaceExisting);

      if (!helperUid) {
        res.status(400).json({ error: 'Selected student UID is required.', code: 'HELPER_REQUIRED' });
        return;
      }

      const expiryCheck = validateAssistantExpiryHours(req.body?.expiryHours);
      if (!expiryCheck.ok) {
        res.status(400).json({ error: expiryCheck.error, code: 'INVALID_EXPIRY' });
        return;
      }

      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }

      const nowMs = getNow();
      const { quiz, activeTask } = await expireStaleTaskIfNeeded({
        db: deps.db,
        idToken: caller.idToken,
        quiz: { ...(rawQuiz as QuizRecord), id: quizId },
        nowMs,
      });

      const authCheck = await verifyTeacherQuizAuthority({ db: deps.db, caller, quiz });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }

      if (quiz.status === 'finalized' || quiz.status === 'finalizing') {
        res.status(409).json({
          error: 'Cannot assign a mark-entry assistant to a finalized quiz.',
          code: 'QUIZ_FINALIZED_READONLY',
        });
        return;
      }

      // Enforce one active assistant at a time unless teacher explicitly chooses replaceExisting
      const hasLiveAssistant = activeTask && isTaskEffectivelyActive(activeTask, nowMs);
      if (hasLiveAssistant && !replaceExisting) {
        res.status(409).json({
          error: `${activeTask.helperName} is already assigned as the active assistant for this quiz. Revoke or confirm replacement first.`,
          code: 'ACTIVE_ASSISTANT_EXISTS',
          activeTask,
        });
        return;
      }

      // Strictly verify selected student is actively enrolled in the exact section
      const eligible = await resolveEligibleSectionStudents({
        db: deps.db,
        idToken: caller.idToken,
        classId: quiz.classId,
        className: quiz.className,
        sectionId: quiz.sectionId,
        sectionName: quiz.sectionName,
        assignedClass: quiz.assignedClass,
        academicSession: quiz.academicSession,
      });

      const selectedStudent = eligible.find((s) => s.studentUid === helperUid);
      if (!selectedStudent) {
        res.status(403).json({
          error:
            'The selected user is not an active enrolled student of this exact class and section.',
          code: 'STUDENT_NOT_ELIGIBLE',
        });
        return;
      }

      const nowIso = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + expiryCheck.hours * 60 * 60 * 1000;
      const expiresAtIso = new Date(expiresAtMs).toISOString();
      const teacherName = cleanStr(authCheck.userDoc.name || quiz.createdByTeacherName);
      const taskId = makeId('qtask');

      const newTask: QuizMarkEntryTask = {
        id: taskId,
        quizId: quiz.id,
        teacherUid: caller.uid,
        teacherName,
        helperUid: selectedStudent.studentUid,
        helperName: selectedStudent.studentName,
        helperRollNumber: selectedStudent.rollNumber,
        helperIsCR: selectedStudent.isCR,
        helperIsGR: selectedStudent.isGR,
        helperGender: selectedStudent.gender,
        sectionSubjectId: quiz.sectionSubjectId,
        classId: quiz.classId,
        className: quiz.className,
        sectionId: quiz.sectionId,
        sectionName: quiz.sectionName,
        assignedClass: quiz.assignedClass,
        subjectName: quiz.subjectName,
        subjectCode: quiz.subjectCode,
        quizName: quiz.quizName,
        quizNumber: quiz.quizNumber,
        totalMarks: quiz.totalMarks,
        quizDate: quiz.quizDate,
        status: 'assigned',
        assignedAt: nowIso,
        expiresAt: expiresAtIso,
        expiresAtMs,
        startedAt: null,
        submittedAt: null,
        revokedAt: null,
        revokedReason: null,
        createdBy: caller.uid,
        updatedAt: nowIso,
      };

      const updatedQuiz: QuizRecord = {
        ...quiz,
        status: quiz.status === 'awaiting_review' ? 'in_progress' : quiz.status,
        currentMarkEntryTaskId: taskId,
        currentAssistantUid: selectedStudent.studentUid,
        currentAssistantName: selectedStudent.studentName,
        currentAssistantRollNumber: selectedStudent.rollNumber,
        currentAssistantStatus: 'assigned',
        currentAssistantExpiresAt: expiresAtIso,
        currentAssistantExpiresAtMs: expiresAtMs,
        updatedAt: nowIso,
      };

      // Atomic commit: revoke old task (if replacing), create new task, update quiz, and log audit.
      // NEVER modifies users/{helperUid} role, CR status, or Firebase custom claims.
      await deps.db.runTransaction(caller.idToken, async (tx) => {
        if (hasLiveAssistant && activeTask) {
          await patchOrSetDocInTx(
            tx,
            'quizMarkEntryTasks',
            activeTask.id,
            {
              status: 'revoked',
              revokedAt: nowIso,
              revokedReason: `Replaced by ${selectedStudent.studentName}`,
              updatedAt: nowIso,
            },
            {
              ...activeTask,
              status: 'revoked',
              revokedAt: nowIso,
              revokedReason: `Replaced by ${selectedStudent.studentName}`,
              updatedAt: nowIso,
            }
          );
        }
        await tx.setDoc('quizMarkEntryTasks', taskId, newTask);
        await patchOrSetDocInTx(
          tx,
          'quizzes',
          quizId,
          {
            status: updatedQuiz.status,
            currentMarkEntryTaskId: taskId,
            currentAssistantUid: selectedStudent.studentUid,
            currentAssistantName: selectedStudent.studentName,
            currentAssistantRollNumber: selectedStudent.rollNumber,
            currentAssistantStatus: 'assigned',
            currentAssistantExpiresAt: expiresAtIso,
            currentAssistantExpiresAtMs: expiresAtMs,
            updatedAt: nowIso,
          },
          updatedQuiz
        );
        await writeQuizAuditEventInTx(tx, {
          quizId,
          eventType: hasLiveAssistant ? 'assistant_replaced' : 'assistant_assigned',
          actorUid: caller.uid,
          actorName: teacherName,
          actorType: 'teacher',
          affectedStudentUid: selectedStudent.studentUid,
          affectedStudentName: selectedStudent.studentName,
          taskId,
          previousValue:
            hasLiveAssistant && activeTask
              ? { helperUid: activeTask.helperUid, helperName: activeTask.helperName }
              : null,
          newValue: {
            helperUid: selectedStudent.studentUid,
            helperName: selectedStudent.studentName,
            expiresAt: expiresAtIso,
            expiryHours: expiryCheck.hours,
          },
          details: `${hasLiveAssistant ? 'Replaced assistant with' : 'Assigned temporary mark-entry access to'} ${selectedStudent.studentName} (${selectedStudent.rollNumber}) for ${expiryCheck.hours}h.`,
          revision: quiz.resultRevision,
          createdAt: nowIso,
        });
      });

      const assistantNotif = formatQuizAssistantMinimalPayload({
        quizName: quiz.quizName,
        subjectName: quiz.subjectName,
        subjectCode: quiz.subjectCode,
        assignedClass: quiz.assignedClass,
        expiryHours: expiryCheck.hours,
      });
      void fanOutNotificationsAndPush({
        db: deps.db,
        idToken: caller.idToken,
        docIdPrefix: `quiz_asst_${taskId}`,
        recipients: [
          {
            uid: selectedStudent.studentUid,
            role: selectedStudent.isGR ? 'gr' : selectedStudent.isCR ? 'cr' : 'student',
          },
        ],
        category: 'marks',
        eventType: 'quiz_assistant_assigned',
        title: assistantNotif.title,
        body: assistantNotif.body,
        url: assistantNotif.url,
        eventId: taskId,
        nowMs,
        actionTab: 'progress',
        classId: quiz.classId || null,
        sectionId: quiz.sectionId || null,
        assignedClass: quiz.assignedClass || null,
        subjectId: quiz.sectionSubjectId || null,
        subjectName: quiz.subjectName,
        subjectCode: quiz.subjectCode || null,
        excludeUid: caller.uid,
      }).catch(() => {});

      res.status(201).json({ quiz: updatedQuiz, task: newTask });
    } catch (err: any) {
      respondQuizRouteError(
        res,
        err,
        { route: 'POST /:quizId/assistant', uid: caller.uid, quizId: cleanStr(req.params.quizId) },
        'ASSIGN_ASSISTANT_FAILED',
        'Failed to assign mark-entry assistant.'
      );
    }
  });

  // -------------------------------------------------------------------------
  // 10. TEACHER: Revoke Active Student Assistant Task
  // -------------------------------------------------------------------------
  router.post('/:quizId/assistant/revoke', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const reason = cleanStr(req.body?.reason) || 'Revoked by quiz owner';
      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }
      const quiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };

      const authCheck = await verifyTeacherQuizAuthority({ db: deps.db, caller, quiz });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }

      if (!quiz.currentMarkEntryTaskId) {
        res.status(404).json({
          error: 'No assistant task is currently attached to this quiz.',
          code: 'NO_ACTIVE_TASK',
        });
        return;
      }

      const rawTask = await deps.db.getDoc('quizMarkEntryTasks', quiz.currentMarkEntryTaskId, caller.idToken);
      if (!rawTask) {
        res.status(404).json({ error: 'Assistant task record not found.', code: 'TASK_NOT_FOUND' });
        return;
      }
      const task: QuizMarkEntryTask = { ...(rawTask as QuizMarkEntryTask), id: quiz.currentMarkEntryTaskId };
      const nowIso = new Date(getNow()).toISOString();

      const revokedTask: QuizMarkEntryTask = {
        ...task,
        status: 'revoked',
        revokedAt: nowIso,
        revokedReason: reason,
        updatedAt: nowIso,
      };
      const updatedQuiz: QuizRecord = {
        ...quiz,
        currentAssistantStatus: 'revoked',
        updatedAt: nowIso,
      };

      await deps.db.runTransaction(caller.idToken, async (tx) => {
        await patchOrSetDocInTx(
          tx,
          'quizMarkEntryTasks',
          task.id,
          {
            status: 'revoked',
            revokedAt: nowIso,
            revokedReason: reason,
            updatedAt: nowIso,
          },
          revokedTask
        );
        await patchOrSetDocInTx(
          tx,
          'quizzes',
          quizId,
          {
            currentAssistantStatus: 'revoked',
            updatedAt: nowIso,
          },
          updatedQuiz
        );
        await writeQuizAuditEventInTx(tx, {
          quizId,
          eventType: 'assistant_revoked',
          actorUid: caller.uid,
          actorName: cleanStr(authCheck.userDoc.name || quiz.createdByTeacherName),
          actorType: 'teacher',
          affectedStudentUid: task.helperUid,
          affectedStudentName: task.helperName,
          taskId: task.id,
          details: `Revoked temporary access for ${task.helperName}. Reason: ${reason}. Previously saved marks preserved.`,
          revision: quiz.resultRevision,
          createdAt: nowIso,
        });
      });

      res.json({ quiz: updatedQuiz, task: revokedTask });
    } catch (err: any) {
      respondQuizRouteError(
        res,
        err,
        { route: 'POST /:quizId/assistant/revoke', uid: caller.uid, quizId: cleanStr(req.params.quizId) },
        'REVOKE_TASK_FAILED',
        'Failed to revoke assistant task.'
      );
    }
  });

  // -------------------------------------------------------------------------
  // 11. STUDENT ASSISTANT: Save Draft Marks (Restricted, Own-Row & Teacher-Protected)
  // -------------------------------------------------------------------------
  router.post('/:quizId/assistant-marks', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const taskId = cleanStr(req.body?.taskId);
      const entries: MarkEntryInputRow[] = Array.isArray(req.body?.entries) ? req.body.entries : [];

      if (entries.length === 0) {
        res.status(400).json({ error: 'At least one mark entry is required.', code: 'EMPTY_ENTRIES' });
        return;
      }

      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }

      const nowMs = getNow();
      const { quiz, activeTask } = await expireStaleTaskIfNeeded({
        db: deps.db,
        idToken: caller.idToken,
        quiz: { ...(rawQuiz as QuizRecord), id: quizId },
        nowMs,
      });

      if (
        !activeTask ||
        (taskId && activeTask.id !== taskId) ||
        activeTask.helperUid !== caller.uid
      ) {
        res.status(403).json({
          error: 'You are not authorized to enter marks for this quiz.',
          code: 'ASSISTANT_UNAUTHORIZED',
        });
        return;
      }

      if (activeTask.status === 'submitted') {
        res.status(403).json({
          error: 'This mark-entry task has already been submitted and closed.',
          code: 'TASK_SUBMITTED',
        });
        return;
      }

      if (activeTask.status === 'revoked') {
        res.status(403).json({
          error: 'Your temporary mark-entry permission has been revoked by the teacher.',
          code: 'TASK_REVOKED',
        });
        return;
      }

      if (!isTaskEffectivelyActive(activeTask, nowMs)) {
        res.status(403).json({
          error: 'Your temporary mark-entry permission has expired.',
          code: 'TASK_EXPIRED',
        });
        return;
      }

      if (quiz.status === 'finalized' || quiz.status === 'finalizing') {
        res.status(409).json({
          error: 'This quiz has already been finalized and is no longer accepting marks.',
          code: 'QUIZ_FINALIZED_READONLY',
        });
        return;
      }

      const txResult = await deps.db.runTransaction(caller.idToken, async (tx) => {
        const studentDocs = await tx.listDocs(`quizzes/${quizId}/students`, 2000);
        const byUid = new Map<string, QuizStudentResult>(
          studentDocs.map((d) => [d.id, hydrateQuizStudentRow(d.id, d.data)])
        );

        const conflicts: MarkConflictDetail[] = [];
        const preparedWrites: Array<{ previous: QuizStudentResult; next: QuizStudentResult }> = [];
        const nowIso = new Date(nowMs).toISOString();

        for (const entry of entries) {
          const studentUid = cleanStr(entry.studentUid);
          const existing = byUid.get(studentUid);
          if (!existing) {
            return {
              errorStatus: 400,
              errorCode: 'STUDENT_NOT_IN_ROSTER',
              errorMessage: `Student "${studentUid}" is not in this quiz roster.`,
            };
          }

          const valCheck = validateObtainedMark(entry.obtainedMarks, quiz.totalMarks);
          if (!valCheck.ok) {
            return {
              errorStatus: 400,
              errorCode: 'INVALID_MARKS',
              errorMessage: `${existing.studentNameSnapshot}: ${valCheck.error}`,
            };
          }

          const perm = evaluateMarkRowWritePermission({
            existing,
            actorType: 'assistant',
            actorUid: caller.uid,
            expectedVersion: entry.expectedVersion,
            forceOverwrite: false, // Assistant can NEVER force overwrite
          });
          if (!perm.allowed) {
            conflicts.push(perm.conflict);
            continue;
          }

          const valueUnchanged =
            existing.obtainedMarks === valCheck.value &&
            existing.entryStatus === valCheck.entryStatus;
          if (valueUnchanged) continue;

          const nextRow: QuizStudentResult = {
            ...existing,
            obtainedMarks: valCheck.value,
            entryStatus: valCheck.entryStatus,
            entrySource: valCheck.entryStatus === 'blank' ? 'none' : 'assistant',
            enteredByUid: valCheck.entryStatus === 'blank' ? null : caller.uid,
            enteredByName: valCheck.entryStatus === 'blank' ? null : activeTask.helperName,
            version: existing.version + 1,
            automaticallyZeroed: false,
            zeroReason: null,
            updatedAt: nowIso,
          };
          preparedWrites.push({ previous: existing, next: nextRow });
          byUid.set(studentUid, nextRow);
        }

        if (conflicts.length > 0) {
          return {
            errorStatus: 409,
            errorCode: conflicts[0].code,
            errorMessage: conflicts[0].message,
            conflicts,
            latestStudents: sortQuizStudentRows([...byUid.values()]),
          };
        }

        for (const w of preparedWrites) {
          await patchOrSetDocInTx(
            tx,
            `quizzes/${quizId}/students`,
            w.next.studentUid,
            {
              obtainedMarks: w.next.obtainedMarks,
              entryStatus: w.next.entryStatus,
              entrySource: w.next.entrySource,
              enteredByUid: w.next.enteredByUid,
              enteredByName: w.next.enteredByName,
              version: w.next.version,
              automaticallyZeroed: false,
              zeroReason: null,
              updatedAt: nowIso,
            },
            w.next
          );
        }

        const wasFirstStart = activeTask.status === 'assigned';
        const taskStartedAt = activeTask.startedAt || nowIso;
        const updatedTask: QuizMarkEntryTask = {
          ...activeTask,
          status: 'in_progress',
          startedAt: taskStartedAt,
          updatedAt: nowIso,
        };
        await patchOrSetDocInTx(
          tx,
          'quizMarkEntryTasks',
          activeTask.id,
          {
            status: 'in_progress',
            startedAt: taskStartedAt,
            updatedAt: nowIso,
          },
          updatedTask
        );

        const allRows = sortQuizStudentRows([...byUid.values()]);
        const stats = computeQuizSummaryStats(allRows, quiz.totalMarks);
        const nextQuizStatus = deriveNonFinalizedQuizStatus(
          quiz.status,
          stats.enteredCount + stats.autoZeroCount,
          false
        );
        const updatedQuiz: QuizRecord = {
          ...quiz,
          status: nextQuizStatus,
          rosterCount: stats.totalStudents,
          enteredCount: stats.enteredCount,
          blankCount: stats.blankCount,
          autoZeroCount: stats.autoZeroCount,
          currentAssistantStatus: 'in_progress',
          updatedAt: nowIso,
        };
        await patchOrSetDocInTx(
          tx,
          'quizzes',
          quizId,
          {
            status: nextQuizStatus,
            rosterCount: stats.totalStudents,
            enteredCount: stats.enteredCount,
            blankCount: stats.blankCount,
            autoZeroCount: stats.autoZeroCount,
            currentAssistantStatus: 'in_progress',
            updatedAt: nowIso,
          },
          updatedQuiz
        );

        if (wasFirstStart) {
          await writeQuizAuditEventInTx(tx, {
            quizId,
            eventType: 'assistant_started',
            actorUid: caller.uid,
            actorName: activeTask.helperName,
            actorType: 'assistant',
            taskId: activeTask.id,
            details: `${activeTask.helperName} started entering quiz marks.`,
            revision: quiz.resultRevision,
            createdAt: nowIso,
          });
        }

        if (preparedWrites.length > 0) {
          await writeQuizAuditEventInTx(tx, {
            quizId,
            eventType: 'assistant_marks_saved',
            actorUid: caller.uid,
            actorName: activeTask.helperName,
            actorType: 'assistant',
            taskId: activeTask.id,
            newValue: preparedWrites.slice(0, 25).map((w) => ({
              studentUid: w.next.studentUid,
              marks: w.next.obtainedMarks,
            })),
            details: `Assistant saved ${preparedWrites.length} mark draft record(s).`,
            revision: quiz.resultRevision,
            createdAt: nowIso,
          });
        }

        return {
          ok: true as const,
          task: updatedTask,
          quiz: updatedQuiz,
          students: allRows,
          savedCount: preparedWrites.length,
          preparedWrites,
          wasFirstStart,
          nowIso,
        };
      });

      if (!('ok' in txResult) || !txResult.ok) {
        const errRes = txResult as {
          errorStatus: number;
          errorMessage: string;
          errorCode: string;
          conflicts?: MarkConflictDetail[];
          latestStudents?: QuizStudentResult[];
        };
        const mappedLatest = errRes.latestStudents?.map((r) => ({
          studentUid: r.studentUid,
          enrollmentId: r.enrollmentId,
          studentNameSnapshot: r.studentNameSnapshot,
          rollNumberSnapshot: r.rollNumberSnapshot,
          obtainedMarks: r.obtainedMarks,
          entryStatus: r.entryStatus,
          entrySource: r.entrySource,
          version: r.version,
          isOwnRow: r.studentUid === caller.uid,
          isTeacherLocked: r.entrySource === 'teacher' && r.entryStatus !== 'blank',
        }));
        res.status(errRes.errorStatus).json({
          error: errRes.errorMessage,
          code: errRes.errorCode,
          conflicts: errRes.conflicts,
          students: mappedLatest,
          latestStudents: mappedLatest,
        });
        return;
      }

      res.json({
        task: txResult.task,
        savedCount: txResult.savedCount,
        progress: {
          rosterCount: txResult.quiz.rosterCount,
          enteredCount: txResult.quiz.enteredCount,
          blankCount: txResult.quiz.blankCount,
        },
        students: txResult.students.map((r) => ({
          studentUid: r.studentUid,
          enrollmentId: r.enrollmentId,
          studentNameSnapshot: r.studentNameSnapshot,
          rollNumberSnapshot: r.rollNumberSnapshot,
          obtainedMarks: r.obtainedMarks,
          entryStatus: r.entryStatus,
          entrySource: r.entrySource,
          version: r.version,
          isOwnRow: r.studentUid === caller.uid,
          isTeacherLocked: r.entrySource === 'teacher' && r.entryStatus !== 'blank',
        })),
      });
    } catch (err: any) {
      respondQuizRouteError(
        res,
        err,
        {
          route: 'POST /:quizId/assistant-marks',
          uid: caller.uid,
          quizId: cleanStr(req.params.quizId),
          taskId: cleanStr(req.body?.taskId),
        },
        'SAVE_ASSISTANT_MARKS_FAILED',
        'Failed to save assistant marks.'
      );
    }
  });

  // -------------------------------------------------------------------------
  // 12. STUDENT ASSISTANT: Submit Task & End Temporary Permission
  // -------------------------------------------------------------------------
  router.post('/:quizId/assistant-submit', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const taskId = cleanStr(req.body?.taskId);
      const entries: MarkEntryInputRow[] = Array.isArray(req.body?.entries) ? req.body.entries : [];

      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }

      const nowMs = getNow();
      const { quiz, activeTask } = await expireStaleTaskIfNeeded({
        db: deps.db,
        idToken: caller.idToken,
        quiz: { ...(rawQuiz as QuizRecord), id: quizId },
        nowMs,
      });

      if (
        !activeTask ||
        (taskId && activeTask.id !== taskId) ||
        activeTask.helperUid !== caller.uid
      ) {
        res.status(403).json({
          error: 'You are not authorized to submit this quiz mark-entry task.',
          code: 'ASSISTANT_UNAUTHORIZED',
        });
        return;
      }

      if (activeTask.status === 'submitted') {
        res.status(409).json({
          error: 'This mark-entry task was already submitted.',
          code: 'TASK_ALREADY_SUBMITTED',
        });
        return;
      }

      if (activeTask.status === 'revoked') {
        res.status(403).json({
          error: 'Your temporary mark-entry access was revoked by the teacher.',
          code: 'TASK_REVOKED',
        });
        return;
      }

      if (!isTaskEffectivelyActive(activeTask, nowMs)) {
        res.status(403).json({
          error: 'Your temporary mark-entry access has expired.',
          code: 'TASK_EXPIRED',
        });
        return;
      }

      if (quiz.status === 'finalized' || quiz.status === 'finalizing') {
        res.status(409).json({
          error: 'Quiz is already finalized.',
          code: 'QUIZ_FINALIZED_READONLY',
        });
        return;
      }

      const txResult = await deps.db.runTransaction(caller.idToken, async (tx) => {
        const studentDocs = await tx.listDocs(`quizzes/${quizId}/students`, 2000);
        const byUid = new Map<string, QuizStudentResult>(
          studentDocs.map((d) => [d.id, hydrateQuizStudentRow(d.id, d.data)])
        );

        const conflicts: MarkConflictDetail[] = [];
        const preparedWrites: QuizStudentResult[] = [];
        const nowIso = new Date(nowMs).toISOString();

        // Save any final unsaved assistant rows cleanly before closing task
        for (const entry of entries) {
          const studentUid = cleanStr(entry.studentUid);
          const existing = byUid.get(studentUid);
          if (!existing) {
            return {
              errorStatus: 400,
              errorCode: 'STUDENT_NOT_IN_ROSTER',
              errorMessage: `Student "${studentUid}" is not in this quiz roster.`,
            };
          }

          const valCheck = validateObtainedMark(entry.obtainedMarks, quiz.totalMarks);
          if (!valCheck.ok) {
            return {
              errorStatus: 400,
              errorCode: 'INVALID_MARKS',
              errorMessage: `${existing.studentNameSnapshot}: ${valCheck.error}`,
            };
          }

          const perm = evaluateMarkRowWritePermission({
            existing,
            actorType: 'assistant',
            actorUid: caller.uid,
            expectedVersion: entry.expectedVersion,
            forceOverwrite: false,
          });
          if (!perm.allowed) {
            conflicts.push(perm.conflict);
            continue;
          }

          if (
            existing.obtainedMarks === valCheck.value &&
            existing.entryStatus === valCheck.entryStatus
          ) {
            continue;
          }

          const nextRow: QuizStudentResult = {
            ...existing,
            obtainedMarks: valCheck.value,
            entryStatus: valCheck.entryStatus,
            entrySource: valCheck.entryStatus === 'blank' ? 'none' : 'assistant',
            enteredByUid: valCheck.entryStatus === 'blank' ? null : caller.uid,
            enteredByName: valCheck.entryStatus === 'blank' ? null : activeTask.helperName,
            version: existing.version + 1,
            automaticallyZeroed: false,
            zeroReason: null,
            updatedAt: nowIso,
          };
          preparedWrites.push(nextRow);
          byUid.set(studentUid, nextRow);
        }

        if (conflicts.length > 0) {
          return {
            errorStatus: 409,
            errorCode: conflicts[0].code,
            errorMessage: conflicts[0].message,
            conflicts,
            latestStudents: sortQuizStudentRows([...byUid.values()]),
          };
        }

        for (const row of preparedWrites) {
          await patchOrSetDocInTx(
            tx,
            `quizzes/${quizId}/students`,
            row.studentUid,
            {
              obtainedMarks: row.obtainedMarks,
              entryStatus: row.entryStatus,
              entrySource: row.entrySource,
              enteredByUid: row.enteredByUid,
              enteredByName: row.enteredByName,
              version: row.version,
              automaticallyZeroed: false,
              zeroReason: null,
              updatedAt: nowIso,
            },
            row
          );
        }

        // End assistant permission immediately — NEVER auto-zero blanks, NEVER finalize quiz.
        // Because tx commits atomically via Firestore :commit, task + quiz + audit validate against
        // the pre-commit active task state cleanly under firestore.rules!
        const taskStartedAt = activeTask.startedAt || nowIso;
        const submittedTask: QuizMarkEntryTask = {
          ...activeTask,
          status: 'submitted',
          startedAt: taskStartedAt,
          submittedAt: nowIso,
          updatedAt: nowIso,
        };
        await patchOrSetDocInTx(
          tx,
          'quizMarkEntryTasks',
          activeTask.id,
          {
            status: 'submitted',
            startedAt: taskStartedAt,
            submittedAt: nowIso,
            updatedAt: nowIso,
          },
          submittedTask
        );

        const allRows = sortQuizStudentRows([...byUid.values()]);
        const stats = computeQuizSummaryStats(allRows, quiz.totalMarks);
        const updatedQuiz: QuizRecord = {
          ...quiz,
          status: 'awaiting_review',
          rosterCount: stats.totalStudents,
          enteredCount: stats.enteredCount,
          blankCount: stats.blankCount,
          autoZeroCount: stats.autoZeroCount,
          currentAssistantStatus: 'submitted',
          lastAssistantSubmittedAt: nowIso,
          updatedAt: nowIso,
        };
        await patchOrSetDocInTx(
          tx,
          'quizzes',
          quizId,
          {
            status: 'awaiting_review',
            rosterCount: stats.totalStudents,
            enteredCount: stats.enteredCount,
            blankCount: stats.blankCount,
            autoZeroCount: stats.autoZeroCount,
            currentAssistantStatus: 'submitted',
            lastAssistantSubmittedAt: nowIso,
            updatedAt: nowIso,
          },
          updatedQuiz
        );

        await writeQuizAuditEventInTx(tx, {
          quizId,
          eventType: 'assistant_submitted',
          actorUid: caller.uid,
          actorName: activeTask.helperName,
          actorType: 'assistant',
          taskId: activeTask.id,
          newValue: {
            enteredCount: stats.enteredCount,
            blankCount: stats.blankCount,
            totalStudents: stats.totalStudents,
          },
          details: `${activeTask.helperName} submitted mark entry (${stats.enteredCount}/${stats.totalStudents} entered, ${stats.blankCount} blank remaining for teacher review). Temporary access ended.`,
          revision: quiz.resultRevision,
          createdAt: nowIso,
        });

        return {
          ok: true as const,
          task: submittedTask,
          quiz: updatedQuiz,
          stats,
          nowIso,
        };
      });

      if (!('ok' in txResult) || !txResult.ok) {
        const errRes = txResult as {
          errorStatus: number;
          errorMessage: string;
          errorCode: string;
          conflicts?: MarkConflictDetail[];
          latestStudents?: QuizStudentResult[];
        };
        const mappedLatest = errRes.latestStudents?.map((r) => ({
          studentUid: r.studentUid,
          enrollmentId: r.enrollmentId,
          studentNameSnapshot: r.studentNameSnapshot,
          rollNumberSnapshot: r.rollNumberSnapshot,
          obtainedMarks: r.obtainedMarks,
          entryStatus: r.entryStatus,
          entrySource: r.entrySource,
          version: r.version,
          isOwnRow: r.studentUid === caller.uid,
          isTeacherLocked: r.entrySource === 'teacher' && r.entryStatus !== 'blank',
        }));
        res.status(errRes.errorStatus).json({
          error: errRes.errorMessage,
          code: errRes.errorCode,
          conflicts: errRes.conflicts,
          students: mappedLatest,
          latestStudents: mappedLatest,
        });
        return;
      }

      res.json({
        submitted: true,
        task: txResult.task,
        summary: {
          totalStudents: txResult.stats.totalStudents,
          enteredCount: txResult.stats.enteredCount,
          blankCount: txResult.stats.blankCount,
        },
      });
    } catch (err: any) {
      respondQuizRouteError(
        res,
        err,
        {
          route: 'POST /:quizId/assistant-submit',
          uid: caller.uid,
          quizId: cleanStr(req.params.quizId),
          taskId: cleanStr(req.body?.taskId),
        },
        'SUBMIT_TASK_FAILED',
        'Failed to submit mark-entry task.'
      );
    }
  });

  // -------------------------------------------------------------------------
  // 13. TEACHER: Finalize Quiz Results (Large-Roster-Safe, Explicit Auto-Zero Confirmation)
  // -------------------------------------------------------------------------
  router.post('/:quizId/finalize', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const confirmAutoZero = Boolean(req.body?.confirmAutoZero);

      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }
      const quiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };

      const authCheck = await verifyTeacherQuizAuthority({ db: deps.db, caller, quiz });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }

      if (quiz.status === 'finalized') {
        res.status(409).json({
          error: 'This quiz is already finalized.',
          code: 'ALREADY_FINALIZED',
        });
        return;
      }

      if (quiz.rosterStatus !== 'ready') {
        res.status(409).json({
          error: 'Quiz roster snapshot is not ready.',
          code: 'ROSTER_NOT_READY',
        });
        return;
      }

      const studentDocs = await deps.db.listDocs(`quizzes/${quizId}/students`, caller.idToken, 5000);
      const students = sortQuizStudentRows(
        studentDocs.map((d) => hydrateQuizStudentRow(d.id, d.data))
      );

      // Validate all existing entered scores before modifying any record
      const blankRows: QuizStudentResult[] = [];
      for (const row of students) {
        if (row.entryStatus === 'blank' || row.obtainedMarks === null) {
          blankRows.push(row);
        } else {
          const check = validateObtainedMark(row.obtainedMarks, quiz.totalMarks);
          if (!check.ok) {
            res.status(400).json({
              error: `Cannot finalize: invalid mark for ${row.studentNameSnapshot} (${check.error}).`,
              code: 'INVALID_MARKS_IN_ROSTER',
            });
            return;
          }
        }
      }

      // Require explicit teacher confirmation whenever blank marks will be auto-zeroed
      if (blankRows.length > 0 && !confirmAutoZero) {
        res.status(400).json({
          error:
            'Some students still have no marks entered. Confirm auto-zero assignment to finalize this quiz.',
          code: 'AUTO_ZERO_CONFIRMATION_REQUIRED',
          blankCount: blankRows.length,
          blankStudents: blankRows.map((r) => ({
            studentUid: r.studentUid,
            studentName: r.studentNameSnapshot,
            rollNumber: r.rollNumberSnapshot,
          })),
        });
        return;
      }

      const nowMs = getNow();
      const nowIso = new Date(nowMs).toISOString();
      const teacherName = cleanStr(authCheck.userDoc.name || quiz.createdByTeacherName);
      const nextRevision = (quiz.resultRevision || 0) + 1;

      // Step 1: Lock quiz in "finalizing" state and close any still-active assistant task so no concurrent helper write can sneak in
      const lockingQuiz: QuizRecord = {
        ...quiz,
        status: 'finalizing',
        updatedAt: nowIso,
      };
      await deps.db.setDoc('quizzes', quizId, lockingQuiz, caller.idToken);

      if (quiz.currentMarkEntryTaskId) {
        const rawTask = await deps.db.getDoc('quizMarkEntryTasks', quiz.currentMarkEntryTaskId, caller.idToken);
        if (rawTask && (rawTask.status === 'assigned' || rawTask.status === 'in_progress')) {
          await deps.db.setDoc(
            'quizMarkEntryTasks',
            quiz.currentMarkEntryTaskId,
            {
              ...rawTask,
              status: 'revoked',
              revokedAt: nowIso,
              revokedReason: 'Closed automatically upon teacher finalization',
              updatedAt: nowIso,
            },
            caller.idToken
          );
          lockingQuiz.currentAssistantStatus = 'revoked';
        }
      }

      // Step 2: Process roster in bounded idempotent chunks (large-roster-safe!)
      const autoZeroedUids: string[] = [];
      const finalizedRows: QuizStudentResult[] = [];

      for (let i = 0; i < students.length; i += FINALIZATION_CHUNK_SIZE) {
        const chunk = students.slice(i, i + FINALIZATION_CHUNK_SIZE);
        for (const row of chunk) {
          const isBlank = row.entryStatus === 'blank' || row.obtainedMarks === null;
          let updatedRow: QuizStudentResult;

          if (isBlank) {
            autoZeroedUids.push(row.studentUid);
            updatedRow = {
              ...row,
              obtainedMarks: 0,
              entryStatus: 'auto_zero',
              entrySource: 'system_finalization',
              enteredByUid: caller.uid,
              enteredByName: `${teacherName} (Auto-Zero at Finalization)`,
              version: row.version + 1,
              automaticallyZeroed: true,
              zeroReason: 'Unentered at teacher finalization',
              finalizedAt: nowIso,
              finalizationRevision: nextRevision,
              updatedAt: nowIso,
            };
          } else {
            // Strictly preserve explicit zero marks as teacher/assistant entered (NEVER misclassify as auto_zero!)
            updatedRow = {
              ...row,
              automaticallyZeroed: row.entryStatus === 'auto_zero' ? true : false,
              zeroReason: row.entryStatus === 'auto_zero' ? row.zeroReason : null,
              finalizedAt: nowIso,
              finalizationRevision: nextRevision,
              updatedAt: nowIso,
            };
          }

          await deps.db.setDoc(
            `quizzes/${quizId}/students`,
            updatedRow.studentUid,
            updatedRow,
            caller.idToken
          );
          finalizedRows.push(updatedRow);
        }
      }

      // Step 3: Verify completeness and commit final quiz state ONLY after every row succeeded
      const finalStats = computeQuizSummaryStats(finalizedRows, quiz.totalMarks);
      if (finalStats.blankCount > 0) {
        res.status(500).json({
          error: 'Finalization aborted: blank result records remain unprocessed. Please retry.',
          code: 'FINALIZATION_INCOMPLETE',
        });
        return;
      }

      const historyEntry = {
        revision: nextRevision,
        finalizedAt: nowIso,
        finalizedByUid: caller.uid,
        finalizedByName: teacherName,
        rosterCount: finalStats.totalStudents,
        enteredCount: finalStats.enteredCount,
        autoZeroCount: finalStats.autoZeroCount,
        averageMarks: finalStats.averageMarks,
      };

      const finalizedQuiz: QuizRecord = {
        ...lockingQuiz,
        status: 'finalized',
        rosterCount: finalStats.totalStudents,
        enteredCount: finalStats.enteredCount,
        blankCount: 0,
        autoZeroCount: finalStats.autoZeroCount,
        resultRevision: nextRevision,
        finalizedAt: nowIso,
        finalizedByUid: caller.uid,
        finalizedByName: teacherName,
        finalizationHistory: [...(quiz.finalizationHistory || []).slice(-19), historyEntry],
        updatedAt: nowIso,
      };
      await deps.db.setDoc('quizzes', quizId, finalizedQuiz, caller.idToken);

      if (autoZeroedUids.length > 0) {
        await writeQuizAuditEvent(deps.db, caller.idToken, {
          quizId,
          eventType: 'marks_auto_zeroed',
          actorUid: caller.uid,
          actorName: teacherName,
          actorType: 'teacher',
          newValue: { autoZeroCount: autoZeroedUids.length, studentUids: autoZeroedUids.slice(0, 50) },
          details: `Automatically assigned 0 marks to ${autoZeroedUids.length} unentered student(s) upon finalization (Rev #${nextRevision}).`,
          revision: nextRevision,
          createdAt: nowIso,
        });
      }

      await writeQuizAuditEvent(deps.db, caller.idToken, {
        quizId,
        eventType: 'quiz_finalized',
        actorUid: caller.uid,
        actorName: teacherName,
        actorType: 'teacher',
        newValue: historyEntry,
        details: `Finalized quiz "${finalizedQuiz.quizName}" (Revision #${nextRevision}) — ${finalStats.totalStudents} students, ${finalStats.autoZeroCount} auto-zeroed.`,
        revision: nextRevision,
        createdAt: nowIso,
      });

      const quizFinalNotif = formatQuizMarksMinimalPayload({
        quizName: finalizedQuiz.quizName,
        subjectName: finalizedQuiz.subjectName,
        subjectCode: finalizedQuiz.subjectCode,
        assignedClass: finalizedQuiz.assignedClass,
      });
      void fanOutNotificationsAndPush({
        db: deps.db,
        idToken: caller.idToken,
        docIdPrefix: `quiz_final_${quizId}_rev${nextRevision}`,
        recipients: finalizedRows
          .filter((r) => Boolean(r.studentUid))
          .map((r) => ({
            uid: r.studentUid,
            role: 'student',
          })),
        category: 'marks',
        eventType: 'quiz_marks_published',
        title: quizFinalNotif.title,
        body: quizFinalNotif.body,
        url: quizFinalNotif.url,
        eventId: `quiz_final_${quizId}_rev${nextRevision}`,
        nowMs,
        actionTab: 'progress',
        classId: finalizedQuiz.classId || null,
        sectionId: finalizedQuiz.sectionId || null,
        assignedClass: finalizedQuiz.assignedClass || null,
        subjectId: finalizedQuiz.sectionSubjectId || null,
        subjectName: finalizedQuiz.subjectName,
        subjectCode: finalizedQuiz.subjectCode || null,
        excludeUid: caller.uid,
      }).catch(() => {});

      res.json({
        quiz: finalizedQuiz,
        students: finalizedRows,
        summary: finalStats,
        autoZeroedCount: autoZeroedUids.length,
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to finalize quiz results.',
        code: 'FINALIZE_QUIZ_FAILED',
      });
    }
  });

  // -------------------------------------------------------------------------
  // 14. TEACHER: Reopen Finalized Quiz (Preserves Scores & Finalization History)
  // -------------------------------------------------------------------------
  router.post('/:quizId/reopen', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const reason = cleanStr(req.body?.reason) || 'Teacher requested post-finalization correction';

      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }
      const quiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };

      const authCheck = await verifyTeacherQuizAuthority({ db: deps.db, caller, quiz });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }

      if (quiz.status !== 'finalized') {
        res.status(409).json({
          error: 'Only finalized quizzes can be reopened.',
          code: 'QUIZ_NOT_FINALIZED',
        });
        return;
      }

      const nowIso = new Date(getNow()).toISOString();
      const teacherName = cleanStr(authCheck.userDoc.name || quiz.createdByTeacherName);

      // Preserve finalized scores (NEVER revert zeros to blank) and keep finalizationHistory intact
      const reopenedQuiz: QuizRecord = {
        ...quiz,
        status: 'in_progress',
        reopenedAt: nowIso,
        reopenedByUid: caller.uid,
        reopenedReason: reason,
        updatedAt: nowIso,
      };
      await deps.db.setDoc('quizzes', quizId, reopenedQuiz, caller.idToken);

      await writeQuizAuditEvent(deps.db, caller.idToken, {
        quizId,
        eventType: 'quiz_reopened',
        actorUid: caller.uid,
        actorName: teacherName,
        actorType: 'teacher',
        previousValue: { status: 'finalized', resultRevision: quiz.resultRevision },
        newValue: { status: 'in_progress', reason },
        details: `Reopened finalized quiz (Rev #${quiz.resultRevision}). Reason: ${reason}`,
        revision: quiz.resultRevision,
        createdAt: nowIso,
      });

      res.json({ quiz: reopenedQuiz });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to reopen finalized quiz.',
        code: 'REOPEN_QUIZ_FAILED',
      });
    }
  });

  // -------------------------------------------------------------------------
  // 15. TEACHER: Authoritative Finalized Results for PDF & Image Export
  // -------------------------------------------------------------------------
  router.get('/:quizId/finalized-results', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }
      const quiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };

      const authCheck = await verifyTeacherQuizAuthority({
        db: deps.db,
        caller,
        quiz,
        allowAdminRead: true,
      });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }

      if (quiz.status !== 'finalized') {
        res.status(409).json({
          error: 'Only finalized quizzes can be exported as official result documents.',
          code: 'QUIZ_NOT_FINALIZED',
        });
        return;
      }

      const studentDocs = await deps.db.listDocs(`quizzes/${quizId}/students`, caller.idToken, 5000);
      const students = sortQuizStudentRows(
        studentDocs.map((d) => hydrateQuizStudentRow(d.id, d.data))
      );
      const summary = computeQuizSummaryStats(students, quiz.totalMarks);

      res.json({
        quiz,
        students,
        summary,
        revision: quiz.resultRevision,
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to retrieve finalized quiz results.',
        code: 'GET_FINALIZED_FAILED',
      });
    }
  });

  // Optional Export Audit Trail Endpoint
  router.post('/:quizId/export-audit', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const format = cleanStr(req.body?.format) === 'png' ? 'png' : 'pdf';
      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }
      const quiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };
      const authCheck = await verifyTeacherQuizAuthority({ db: deps.db, caller, quiz });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }

      await writeQuizAuditEvent(deps.db, caller.idToken, {
        quizId,
        eventType: 'results_exported',
        actorUid: caller.uid,
        actorName: cleanStr(authCheck.userDoc.name || quiz.createdByTeacherName),
        actorType: 'teacher',
        newValue: { format, revision: quiz.resultRevision },
        details: `Exported finalized resultsheet (${format.toUpperCase()}, Revision #${quiz.resultRevision}).`,
        revision: quiz.resultRevision,
        createdAt: new Date(getNow()).toISOString(),
      });

      res.json({ logged: true });
    } catch {
      res.json({ logged: false });
    }
  });

  // -------------------------------------------------------------------------
  // 16. TEACHER / ADMIN ONLY: Quiz Audit History
  // -------------------------------------------------------------------------
  router.get('/:quizId/audit-history', async (req: Request, res: Response) => {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const quizId = cleanStr(req.params.quizId);
      const rawQuiz = await deps.db.getDoc('quizzes', quizId, caller.idToken);
      if (!rawQuiz) {
        res.status(404).json({ error: 'Quiz not found.', code: 'QUIZ_NOT_FOUND' });
        return;
      }
      const quiz: QuizRecord = { ...(rawQuiz as QuizRecord), id: quizId };

      const authCheck = await verifyTeacherQuizAuthority({
        db: deps.db,
        caller,
        quiz,
        allowAdminRead: true,
      });
      if (!authCheck.ok) {
        res.status(authCheck.status).json({ error: authCheck.error, code: authCheck.code });
        return;
      }

      const docs = await deps.db.listDocs(`quizzes/${quizId}/auditEvents`, caller.idToken, 500);
      const events = docs
        .map((d) => ({ ...(d.data as QuizAuditEvent), id: d.id }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      res.json({ events });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to load quiz audit history.',
        code: 'GET_AUDIT_FAILED',
      });
    }
  });

  return router;
}
