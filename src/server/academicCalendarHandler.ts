/**
 * Admin-Owned Institutional Academic Calendar API (Phase 3)
 *
 * Mounted at `/api/academic/calendar` in `server.ts`.
 *
 * Ownership boundary:
 * - Master Admin exclusively manages institutional semester boundaries, university/public
 *   holidays, semester breaks, institutional/class/section closures, and special working days.
 * - Weekly class timetables remain exclusively owned and published by authorized CRs via the
 *   existing CR Panel (`schedules/schedule_{classKey}`).
 *
 * Endpoints:
 * - GET    /api/academic/calendar/settings
 * - PUT    /api/academic/calendar/settings
 * - GET    /api/academic/calendar
 * - POST   /api/academic/calendar
 * - PATCH  /api/academic/calendar/:entryId
 * - DELETE /api/academic/calendar/:entryId
 */

import crypto from 'node:crypto';
import express, { Request, Response, Router } from 'express';
import type { InvitationVerifiedCaller } from './teacherInvitationHandler';
import type { PushDbAdapter } from './pushNotificationHandler';
import {
  ACADEMIC_CALENDAR_TIMEZONE,
  type AcademicCalendarEntry,
  type AcademicCalendarEntryType,
  type AcademicCalendarScope,
  type AcademicCalendarSettings,
  type AcademicCalendarStatus,
  type HistoricalSemesterRecord,
  compareIsoDates,
  isValidIsoDateString,
  validateAcademicCalendarEntryInput,
  validateAcademicCalendarSettingsInput,
} from '../lib/academicCalendarPolicy';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';

export interface AcademicCalendarMutationEvent {
  action: 'settings_updated' | 'entry_created' | 'entry_updated' | 'entry_deleted';
  scope: string;
  startDate?: string | null;
  endDate?: string | null;
  classId?: string | null;
  sectionId?: string | null;
  idToken: string;
}

export interface AcademicCalendarHandlerOptions {
  authenticate: (req: Request) => Promise<InvitationVerifiedCaller | null>;
  db: PushDbAdapter;
  now?: () => number;
  onCalendarMutated?: (event: AcademicCalendarMutationEvent) => Promise<void> | void;
}

const VALID_DOC_ID_REGEX = /^[a-zA-Z0-9_-]{1,120}$/;

function cleanStr(val: unknown): string {
  return String(val ?? '').trim();
}

function normalizeRoleList(userDoc: Record<string, any> | null | undefined): string[] {
  const list = Array.isArray(userDoc?.roles)
    ? userDoc!.roles.map((r: any) => cleanStr(r).toLowerCase()).filter(Boolean)
    : [];
  const primary = cleanStr(userDoc?.role).toLowerCase();
  if (primary && !list.includes(primary)) list.push(primary);
  return list;
}

function isAccountBlocked(userDoc: Record<string, any> | null | undefined): boolean {
  if (!userDoc) return false;
  const status = cleanStr(userDoc.status || 'active').toLowerCase();
  return status === 'suspended' || status === 'deleted' || userDoc.isDeleted === true;
}

function isMasterAdminUser(
  caller: InvitationVerifiedCaller,
  userDoc: Record<string, any> | null | undefined
): boolean {
  if (isAccountBlocked(userDoc)) return false;
  if (isMasterAdminEmailPolicy(caller.email)) return true;
  const roles = normalizeRoleList(userDoc);
  return roles.includes('master_admin') || roles.includes('admin');
}

function isEntityArchived(docData: Record<string, any> | null | undefined): boolean {
  if (!docData) return true;
  if (docData.isArchived === true || docData.isDeleted === true) return true;
  const status = cleanStr(docData.status || 'active').toLowerCase();
  return status === 'archived' || status === 'deleted' || status === 'inactive';
}

export function normalizeAcademicCalendarSettingsDoc(
  raw: Record<string, any> | null | undefined
): AcademicCalendarSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const start = cleanStr(raw.semesterStartDate);
  const end = cleanStr(raw.semesterEndDate);
  const history: HistoricalSemesterRecord[] = Array.isArray(raw.semesterHistory)
    ? raw.semesterHistory
        .filter((h) => h && typeof h === 'object' && cleanStr(h.session))
        .map((h) => ({
          session: cleanStr(h.session),
          startDate: cleanStr(h.startDate),
          endDate: cleanStr(h.endDate),
          archivedAt: cleanStr(h.archivedAt) || undefined,
          archivedBy: cleanStr(h.archivedBy) || undefined,
        }))
    : [];

  return {
    id: cleanStr(raw.id) || 'default',
    timezone: ACADEMIC_CALENDAR_TIMEZONE,
    activeAcademicSession: cleanStr(raw.activeAcademicSession),
    semesterStartDate: isValidIsoDateString(start) ? start : null,
    semesterEndDate: isValidIsoDateString(end) ? end : null,
    semesterHistory: history,
    updatedAt: cleanStr(raw.updatedAt) || undefined,
    updatedBy: cleanStr(raw.updatedBy) || undefined,
    updatedByEmail: cleanStr(raw.updatedByEmail) || undefined,
  };
}

export function normalizeAcademicCalendarEntryDoc(
  id: string,
  raw: Record<string, any> | null | undefined
): AcademicCalendarEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanStr(raw.title);
  const startDate = cleanStr(raw.startDate);
  const endDate = cleanStr(raw.endDate || raw.startDate);
  const type = cleanStr(raw.type).toLowerCase() as AcademicCalendarEntryType;
  const scope = (cleanStr(raw.scope || 'institution').toLowerCase() ||
    'institution') as AcademicCalendarScope;
  const status = (cleanStr(raw.status || 'active').toLowerCase() ||
    'active') as AcademicCalendarStatus;

  if (!title || !isValidIsoDateString(startDate) || !isValidIsoDateString(endDate)) {
    return null;
  }

  return {
    id: cleanStr(raw.id) || id,
    title,
    description: cleanStr(raw.description ?? raw.reason),
    reason: cleanStr(raw.reason ?? raw.description),
    type,
    startDate,
    endDate,
    scope,
    classId: cleanStr(raw.classId) || null,
    className: cleanStr(raw.className) || null,
    sectionId: cleanStr(raw.sectionId) || null,
    sectionName: cleanStr(raw.sectionName) || null,
    assignedClass: cleanStr(raw.assignedClass) || null,
    status,
    createdBy: cleanStr(raw.createdBy) || undefined,
    createdByEmail: cleanStr(raw.createdByEmail) || undefined,
    createdAt: cleanStr(raw.createdAt) || undefined,
    updatedBy: cleanStr(raw.updatedBy) || undefined,
    updatedByEmail: cleanStr(raw.updatedByEmail) || undefined,
    updatedAt: cleanStr(raw.updatedAt) || undefined,
  };
}

/**
 * Loads institutional academic calendar settings and all calendar entries once in parallel.
 * Reused by `scheduleNotificationHandler.ts` to avoid repeated Firestore reads per section.
 */
export async function loadAcademicCalendarBundle(
  db: PushDbAdapter,
  idToken = ''
): Promise<{
  settings: AcademicCalendarSettings | null;
  entries: AcademicCalendarEntry[];
}> {
  const [rawSettings, rawEntries] = await Promise.all([
    db.getDoc('academicCalendarSettings', 'default', idToken).catch(() => null),
    db.listDocs('academicCalendar', idToken, 2000).catch(() => []),
  ]);

  const settings = normalizeAcademicCalendarSettingsDoc(rawSettings);
  const entries: AcademicCalendarEntry[] = [];
  for (const doc of rawEntries) {
    const normalized = normalizeAcademicCalendarEntryDoc(doc.id, doc.data);
    if (normalized) entries.push(normalized);
  }
  entries.sort((a, b) => {
    const startCmp = compareIsoDates(a.startDate, b.startDate);
    if (startCmp !== 0) return startCmp;
    const endCmp = compareIsoDates(a.endDate, b.endDate);
    if (endCmp !== 0) return endCmp;
    return a.id.localeCompare(b.id);
  });

  return { settings, entries };
}

export function createAcademicCalendarRouter(options: AcademicCalendarHandlerOptions): Router {
  const { authenticate, db } = options;
  const getNow = options.now || (() => Date.now());
  const router: Router = express.Router();

  async function resolveAndValidateTargetScope(params: {
    scope: AcademicCalendarScope;
    classId: string | null;
    sectionId: string | null;
    idToken: string;
  }): Promise<
    | {
        ok: true;
        classId: string | null;
        className: string | null;
        sectionId: string | null;
        sectionName: string | null;
        assignedClass: string | null;
      }
    | { ok: false; statusCode: number; code: string; error: string }
  > {
    if (params.scope === 'institution') {
      return {
        ok: true,
        classId: null,
        className: null,
        sectionId: null,
        sectionName: null,
        assignedClass: null,
      };
    }

    if (!params.classId) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_CLASS_ID',
        error: 'A valid classId is required for class or section scoped calendar entries.',
      };
    }

    const classDoc = await db.getDoc('academicClasses', params.classId, params.idToken).catch(() => null);
    if (!classDoc || isEntityArchived(classDoc)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'CLASS_NOT_FOUND_OR_INELIGIBLE',
        error: 'Selected class does not exist or is archived/ineligible.',
      };
    }

    const className = cleanStr(classDoc.name || classDoc.fullName || params.classId);

    if (params.scope === 'class') {
      return {
        ok: true,
        classId: params.classId,
        className,
        sectionId: null,
        sectionName: null,
        assignedClass: null,
      };
    }

    // section scope
    if (!params.sectionId) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_SECTION_ID',
        error: 'A valid sectionId is required for section-scoped calendar entries.',
      };
    }

    const sectionDoc = await db.getDoc('sections', params.sectionId, params.idToken).catch(() => null);
    if (!sectionDoc || isEntityArchived(sectionDoc)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'SECTION_NOT_FOUND_OR_INELIGIBLE',
        error: 'Selected section does not exist or is archived/ineligible.',
      };
    }

    const sectionOwnerClassId = cleanStr(sectionDoc.classId);
    if (sectionOwnerClassId !== params.classId) {
      return {
        ok: false,
        statusCode: 400,
        code: 'SECTION_CLASS_MISMATCH',
        error: 'Selected section does not belong to the specified class.',
      };
    }

    const sectionName = cleanStr(sectionDoc.name || params.sectionId);
    const assignedClass =
      cleanStr(sectionDoc.label) ||
      `${className} — ${sectionName.toLowerCase().startsWith('section') ? sectionName : `Section ${sectionName}`}`;

    return {
      ok: true,
      classId: params.classId,
      className,
      sectionId: params.sectionId,
      sectionName,
      assignedClass,
    };
  }

  async function writeAuditLogSafe(params: {
    action: string;
    performedBy: string;
    details: string;
    idToken: string;
    nowIso: string;
  }) {
    const auditId = `log_cal_${getNow()}_${crypto.randomBytes(3).toString('hex')}`;
    await db
      .setDoc(
        'auditLogs',
        auditId,
        {
          id: auditId,
          action: params.action,
          performedBy: params.performedBy,
          details: params.details,
          category: 'academic',
          status: 'success',
          timestamp: params.nowIso,
          createdAt: params.nowIso,
        },
        params.idToken
      )
      .catch(() => {});
  }

  // 1. GET /api/academic/calendar/settings
  router.get('/settings', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      if (isAccountBlocked(userDoc)) {
        res.status(403).json({ error: 'Inactive or suspended accounts cannot access calendar data.', code: 'FORBIDDEN' });
        return;
      }

      const raw = await db.getDoc('academicCalendarSettings', 'default', caller.idToken).catch(() => null);
      const normalized = normalizeAcademicCalendarSettingsDoc(raw);

      res.json({
        success: true,
        configured: Boolean(normalized && normalized.activeAcademicSession),
        settings: normalized || {
          id: 'default',
          timezone: ACADEMIC_CALENDAR_TIMEZONE,
          activeAcademicSession: '',
          semesterStartDate: null,
          semesterEndDate: null,
          semesterHistory: [],
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load academic calendar settings.' });
    }
  });

  // 2. PUT /api/academic/calendar/settings (Master Admin Only)
  router.put('/settings', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      if (!isMasterAdminUser(caller, userDoc)) {
        res.status(403).json({
          error: 'Only authorized Master Admin can update institutional academic calendar settings.',
          code: 'FORBIDDEN_ADMIN_ONLY',
        });
        return;
      }

      const validation = validateAcademicCalendarSettingsInput({
        activeAcademicSession: req.body?.activeAcademicSession,
        semesterStartDate: req.body?.semesterStartDate,
        semesterEndDate: req.body?.semesterEndDate,
        timezone: req.body?.timezone || ACADEMIC_CALENDAR_TIMEZONE,
      });

      if (!validation.valid || !validation.normalized) {
        res.status(400).json({
          error: validation.errors[0] || 'Invalid academic calendar settings.',
          errors: validation.errors,
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const nowIso = new Date(getNow()).toISOString();
      const existingRaw = await db
        .getDoc('academicCalendarSettings', 'default', caller.idToken)
        .catch(() => null);
      const existing = normalizeAcademicCalendarSettingsDoc(existingRaw);

      const history: HistoricalSemesterRecord[] = Array.isArray(existing?.semesterHistory)
        ? [...existing!.semesterHistory]
        : [];

      const archivePrev = req.body?.archivePreviousSession === true;
      if (
        archivePrev &&
        existing &&
        existing.activeAcademicSession &&
        existing.semesterStartDate &&
        existing.semesterEndDate &&
        (existing.activeAcademicSession !== validation.normalized.activeAcademicSession ||
          existing.semesterStartDate !== validation.normalized.semesterStartDate ||
          existing.semesterEndDate !== validation.normalized.semesterEndDate)
      ) {
        history.unshift({
          session: existing.activeAcademicSession,
          startDate: existing.semesterStartDate,
          endDate: existing.semesterEndDate,
          archivedAt: nowIso,
          archivedBy: caller.uid,
        });
      }

      const payload: AcademicCalendarSettings = {
        id: 'default',
        timezone: ACADEMIC_CALENDAR_TIMEZONE,
        activeAcademicSession: validation.normalized.activeAcademicSession,
        semesterStartDate: validation.normalized.semesterStartDate,
        semesterEndDate: validation.normalized.semesterEndDate,
        semesterHistory: history.slice(0, 25),
        updatedAt: nowIso,
        updatedBy: caller.uid,
        updatedByEmail: caller.email,
      };

      await db.setDoc('academicCalendarSettings', 'default', payload, caller.idToken);

      await writeAuditLogSafe({
        action: 'Academic Calendar Settings Updated',
        performedBy: caller.email || caller.uid,
        details: `Updated institutional session "${payload.activeAcademicSession}" (${payload.semesterStartDate || 'unbounded'} to ${payload.semesterEndDate || 'unbounded'}, ${ACADEMIC_CALENDAR_TIMEZONE}).`,
        idToken: caller.idToken,
        nowIso,
      });

      if (options.onCalendarMutated) {
        await Promise.resolve(
          options.onCalendarMutated({
            action: 'settings_updated',
            scope: 'institution',
            startDate: null,
            endDate: null,
            classId: null,
            sectionId: null,
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.json({ success: true, settings: payload });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update academic calendar settings.' });
    }
  });

  // 3. GET /api/academic/calendar (Paginated List for Authenticated Active Users)
  router.get('/', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      if (isAccountBlocked(userDoc)) {
        res.status(403).json({ error: 'Inactive or suspended accounts cannot access calendar data.', code: 'FORBIDDEN' });
        return;
      }

      const statusFilter = cleanStr(req.query?.status || 'all').toLowerCase();
      const typeFilter = cleanStr(req.query?.type).toLowerCase();
      const scopeFilter = cleanStr(req.query?.scope).toLowerCase();
      const classIdFilter = cleanStr(req.query?.classId);
      const sectionIdFilter = cleanStr(req.query?.sectionId);
      const fromDate = cleanStr(req.query?.fromDate);
      const toDate = cleanStr(req.query?.toDate);

      if (fromDate && !isValidIsoDateString(fromDate)) {
        res.status(400).json({ error: 'fromDate must be a valid YYYY-MM-DD date.', code: 'INVALID_DATE' });
        return;
      }
      if (toDate && !isValidIsoDateString(toDate)) {
        res.status(400).json({ error: 'toDate must be a valid YYYY-MM-DD date.', code: 'INVALID_DATE' });
        return;
      }

      const requestedPageSize = Number(req.query?.pageSize || 50);
      const pageSize = Number.isFinite(requestedPageSize)
        ? Math.max(1, Math.min(200, Math.floor(requestedPageSize)))
        : 50;
      const cursorRaw = Number(req.query?.cursor || 0);
      const offset = Number.isFinite(cursorRaw) && cursorRaw > 0 ? Math.floor(cursorRaw) : 0;

      const { entries: allEntries } = await loadAcademicCalendarBundle(db, caller.idToken);

      const filtered = allEntries.filter((entry) => {
        if (statusFilter && statusFilter !== 'all' && entry.status !== statusFilter) return false;
        if (typeFilter && entry.type !== typeFilter) return false;
        if (scopeFilter && entry.scope !== scopeFilter) return false;
        if (classIdFilter) {
          if (entry.scope === 'class' && entry.classId !== classIdFilter) return false;
          if (entry.scope === 'section' && entry.classId !== classIdFilter) return false;
        }
        if (sectionIdFilter) {
          if (entry.scope === 'section' && entry.sectionId !== sectionIdFilter) return false;
        }
        if (fromDate && compareIsoDates(entry.endDate, fromDate) < 0) return false;
        if (toDate && compareIsoDates(entry.startDate, toDate) > 0) return false;
        return true;
      });

      const pageItems = filtered.slice(offset, offset + pageSize);
      const nextOffset = offset + pageItems.length;
      const hasMore = nextOffset < filtered.length;

      res.json({
        success: true,
        entries: pageItems,
        totalCount: filtered.length,
        pageSize,
        nextCursor: hasMore ? String(nextOffset) : null,
        hasMore,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load academic calendar entries.' });
    }
  });

  // 4. POST /api/academic/calendar (Master Admin Only)
  router.post('/', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      if (!isMasterAdminUser(caller, userDoc)) {
        res.status(403).json({
          error: 'Only authorized Master Admin can create institutional academic calendar entries.',
          code: 'FORBIDDEN_ADMIN_ONLY',
        });
        return;
      }

      const validation = validateAcademicCalendarEntryInput({
        title: req.body?.title,
        description: req.body?.description ?? req.body?.reason,
        type: req.body?.type,
        startDate: req.body?.startDate,
        endDate: req.body?.endDate || req.body?.startDate,
        scope: req.body?.scope || 'institution',
        classId: req.body?.classId,
        sectionId: req.body?.sectionId,
        status: req.body?.status || 'active',
      });

      if (!validation.valid || !validation.normalized) {
        res.status(400).json({
          error: validation.errors[0] || 'Invalid calendar entry payload.',
          errors: validation.errors,
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const scopeCheck = await resolveAndValidateTargetScope({
        scope: validation.normalized.scope,
        classId: validation.normalized.classId,
        sectionId: validation.normalized.sectionId,
        idToken: caller.idToken,
      });

      if (!scopeCheck.ok) {
        res.status(scopeCheck.statusCode).json({
          error: scopeCheck.error,
          code: scopeCheck.code,
        });
        return;
      }

      const nowMs = getNow();
      const nowIso = new Date(nowMs).toISOString();
      const entryId = `cal_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;

      const entryDoc: AcademicCalendarEntry = {
        id: entryId,
        title: validation.normalized.title,
        description: validation.normalized.description,
        reason: validation.normalized.description,
        type: validation.normalized.type,
        startDate: validation.normalized.startDate,
        endDate: validation.normalized.endDate,
        scope: validation.normalized.scope,
        classId: scopeCheck.classId,
        className: scopeCheck.className,
        sectionId: scopeCheck.sectionId,
        sectionName: scopeCheck.sectionName,
        assignedClass: scopeCheck.assignedClass,
        status: validation.normalized.status,
        createdBy: caller.uid,
        createdByEmail: caller.email,
        createdAt: nowIso,
        updatedBy: caller.uid,
        updatedByEmail: caller.email,
        updatedAt: nowIso,
      };

      await db.setDoc('academicCalendar', entryId, entryDoc, caller.idToken);

      await writeAuditLogSafe({
        action: 'Academic Calendar Entry Created',
        performedBy: caller.email || caller.uid,
        details: `Created ${entryDoc.type} "${entryDoc.title}" (${entryDoc.startDate} to ${entryDoc.endDate}, scope: ${entryDoc.scope}${entryDoc.assignedClass ? ` — ${entryDoc.assignedClass}` : entryDoc.className ? ` — ${entryDoc.className}` : ''}).`,
        idToken: caller.idToken,
        nowIso,
      });

      if (options.onCalendarMutated) {
        await Promise.resolve(
          options.onCalendarMutated({
            action: 'entry_created',
            scope: entryDoc.scope,
            startDate: entryDoc.startDate,
            endDate: entryDoc.endDate,
            classId: entryDoc.classId,
            sectionId: entryDoc.sectionId,
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.status(201).json({ success: true, entry: entryDoc });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to create academic calendar entry.' });
    }
  });

  // 5. PATCH /api/academic/calendar/:entryId (Master Admin Only)
  router.patch('/:entryId', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      if (!isMasterAdminUser(caller, userDoc)) {
        res.status(403).json({
          error: 'Only authorized Master Admin can update institutional academic calendar entries.',
          code: 'FORBIDDEN_ADMIN_ONLY',
        });
        return;
      }

      const entryId = cleanStr(req.params?.entryId);
      if (!VALID_DOC_ID_REGEX.test(entryId)) {
        res.status(400).json({ error: 'Invalid calendar entry ID.', code: 'INVALID_ENTRY_ID' });
        return;
      }

      const existingRaw = await db.getDoc('academicCalendar', entryId, caller.idToken).catch(() => null);
      const existing = normalizeAcademicCalendarEntryDoc(entryId, existingRaw);
      if (!existing) {
        res.status(404).json({ error: 'Academic calendar entry not found.', code: 'NOT_FOUND' });
        return;
      }

      const nextScope = (cleanStr(req.body?.scope ?? existing.scope).toLowerCase() ||
        existing.scope) as AcademicCalendarScope;

      // Clean scope-dependent target IDs cleanly when caller switches scope
      const rawNextClassId =
        req.body?.classId !== undefined
          ? req.body.classId
          : nextScope === 'institution'
            ? null
            : existing.classId;
      const rawNextSectionId =
        req.body?.sectionId !== undefined
          ? req.body.sectionId
          : nextScope === 'section'
            ? existing.sectionId
            : null;

      const validation = validateAcademicCalendarEntryInput({
        title: req.body?.title !== undefined ? req.body.title : existing.title,
        description:
          req.body?.description !== undefined
            ? req.body.description
            : req.body?.reason !== undefined
              ? req.body.reason
              : existing.description,
        type: req.body?.type !== undefined ? req.body.type : existing.type,
        startDate: req.body?.startDate !== undefined ? req.body.startDate : existing.startDate,
        endDate: req.body?.endDate !== undefined ? req.body.endDate : existing.endDate,
        scope: nextScope,
        classId: rawNextClassId,
        sectionId: rawNextSectionId,
        status: req.body?.status !== undefined ? req.body.status : existing.status,
      });

      if (!validation.valid || !validation.normalized) {
        res.status(400).json({
          error: validation.errors[0] || 'Invalid calendar entry update payload.',
          errors: validation.errors,
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const scopeCheck = await resolveAndValidateTargetScope({
        scope: validation.normalized.scope,
        classId: validation.normalized.classId,
        sectionId: validation.normalized.sectionId,
        idToken: caller.idToken,
      });

      if (!scopeCheck.ok) {
        res.status(scopeCheck.statusCode).json({
          error: scopeCheck.error,
          code: scopeCheck.code,
        });
        return;
      }

      const nowIso = new Date(getNow()).toISOString();
      const updatedDoc: AcademicCalendarEntry = {
        id: entryId,
        title: validation.normalized.title,
        description: validation.normalized.description,
        reason: validation.normalized.description,
        type: validation.normalized.type,
        startDate: validation.normalized.startDate,
        endDate: validation.normalized.endDate,
        scope: validation.normalized.scope,
        classId: scopeCheck.classId,
        className: scopeCheck.className,
        sectionId: scopeCheck.sectionId,
        sectionName: scopeCheck.sectionName,
        assignedClass: scopeCheck.assignedClass,
        status: validation.normalized.status,
        createdBy: existing.createdBy || caller.uid,
        createdByEmail: existing.createdByEmail || caller.email,
        createdAt: existing.createdAt || nowIso,
        updatedBy: caller.uid,
        updatedByEmail: caller.email,
        updatedAt: nowIso,
      };

      await db.setDoc('academicCalendar', entryId, updatedDoc, caller.idToken);

      await writeAuditLogSafe({
        action: 'Academic Calendar Entry Updated',
        performedBy: caller.email || caller.uid,
        details: `Updated ${updatedDoc.type} "${updatedDoc.title}" (${updatedDoc.startDate} to ${updatedDoc.endDate}, status: ${updatedDoc.status}).`,
        idToken: caller.idToken,
        nowIso,
      });

      if (options.onCalendarMutated) {
        const minStart =
          existing.startDate && updatedDoc.startDate
            ? existing.startDate < updatedDoc.startDate
              ? existing.startDate
              : updatedDoc.startDate
            : updatedDoc.startDate || existing.startDate;
        const maxEnd =
          existing.endDate && updatedDoc.endDate
            ? existing.endDate > updatedDoc.endDate
              ? existing.endDate
              : updatedDoc.endDate
            : updatedDoc.endDate || existing.endDate;
        await Promise.resolve(
          options.onCalendarMutated({
            action: 'entry_updated',
            scope: existing.scope !== updatedDoc.scope ? 'institution' : updatedDoc.scope,
            startDate: minStart,
            endDate: maxEnd,
            classId: updatedDoc.classId || existing.classId,
            sectionId: updatedDoc.sectionId || existing.sectionId,
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.json({ success: true, entry: updatedDoc });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update academic calendar entry.' });
    }
  });

  // 6. DELETE /api/academic/calendar/:entryId (Master Admin Only)
  router.delete('/:entryId', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    try {
      const userDoc = await db.getDoc('users', caller.uid, caller.idToken).catch(() => null);
      if (!isMasterAdminUser(caller, userDoc)) {
        res.status(403).json({
          error: 'Only authorized Master Admin can delete institutional academic calendar entries.',
          code: 'FORBIDDEN_ADMIN_ONLY',
        });
        return;
      }

      const entryId = cleanStr(req.params?.entryId);
      if (!VALID_DOC_ID_REGEX.test(entryId)) {
        res.status(400).json({ error: 'Invalid calendar entry ID.', code: 'INVALID_ENTRY_ID' });
        return;
      }

      const existingRaw = await db.getDoc('academicCalendar', entryId, caller.idToken).catch(() => null);
      if (!existingRaw) {
        res.status(404).json({ error: 'Academic calendar entry not found.', code: 'NOT_FOUND' });
        return;
      }

      if (!db.deleteDoc) {
        res.status(501).json({
          error: 'Delete operation is not supported by the active database adapter.',
          code: 'DELETE_UNSUPPORTED',
        });
        return;
      }

      await db.deleteDoc('academicCalendar', entryId, caller.idToken);

      const nowIso = new Date(getNow()).toISOString();
      await writeAuditLogSafe({
        action: 'Academic Calendar Entry Deleted',
        performedBy: caller.email || caller.uid,
        details: `Deleted calendar entry "${cleanStr(existingRaw.title) || entryId}" (${cleanStr(existingRaw.startDate)} to ${cleanStr(existingRaw.endDate)}).`,
        idToken: caller.idToken,
        nowIso,
      });

      if (options.onCalendarMutated) {
        await Promise.resolve(
          options.onCalendarMutated({
            action: 'entry_deleted',
            scope: cleanStr(existingRaw.scope) || 'institution',
            startDate: cleanStr(existingRaw.startDate) || null,
            endDate: cleanStr(existingRaw.endDate) || null,
            classId: cleanStr(existingRaw.classId) || null,
            sectionId: cleanStr(existingRaw.sectionId) || null,
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.json({ success: true, deletedId: entryId });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to delete academic calendar entry.' });
    }
  });

  return router;
}
