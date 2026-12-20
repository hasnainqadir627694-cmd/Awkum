import crypto from 'node:crypto';
import express, { Request, Response, Router } from 'express';
import {
  DEVELOPER_PROFILE_COLLECTION,
  DEVELOPER_PROFILE_DOC_ID,
  DEVELOPER_TEAM_MEMBERS_COLLECTION,
  DeveloperTeamMemberSource,
  INITIAL_DEVELOPER_PROFILE,
  MAX_TEAM_MEMBERS,
  PublicDeveloperTeamMember,
  buildSortedPublicTeamProjection,
  cloneDeveloperProfile,
  parsePrivateTeamMemberDoc,
  sanitizeTeamMemberId,
  sortAdminTeamMembers,
  validateAndSanitizeTeamMemberInput,
} from '../lib/developerProfilePolicy';
import {
  MasterAdminVerifiedCaller,
  evaluateMasterAdminAuthorization,
  sendSanitizedApiError,
} from './masterAdminAuth';

export interface DeveloperTeamTxContext {
  getDoc: (collection: string, docId: string) => Promise<Record<string, any> | null>;
  listDocs: (
    collection: string,
    maxDocs?: number
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  setDoc: (collection: string, docId: string, data: Record<string, any>) => Promise<void>;
  patchDoc?: (
    collection: string,
    docId: string,
    partialData: Record<string, any>
  ) => Promise<void>;
  addDoc?: (collection: string, data: Record<string, any>) => Promise<string>;
}

export interface DeveloperTeamDbAdapter {
  getDoc: (
    collection: string,
    docId: string,
    callerIdToken: string
  ) => Promise<Record<string, any> | null>;
  setDoc: (
    collection: string,
    docId: string,
    data: Record<string, any>,
    callerIdToken: string
  ) => Promise<void>;
  patchDoc?: (
    collection: string,
    docId: string,
    partialData: Record<string, any>,
    callerIdToken: string
  ) => Promise<void>;
  listDocs: (
    collection: string,
    callerIdToken: string,
    maxDocs?: number
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  deleteDoc?: (collection: string, docId: string, callerIdToken: string) => Promise<void>;
  addDoc: (
    collection: string,
    data: Record<string, any>,
    callerIdToken: string
  ) => Promise<string>;
  runTransaction?: <T>(
    callerIdToken: string,
    fn: (tx: DeveloperTeamTxContext) => Promise<T>
  ) => Promise<T>;
}

export interface CreateDeveloperTeamRouterOptions {
  authenticate: (req: Request) => Promise<MasterAdminVerifiedCaller | null>;
  getMasterAdminAuthDoc: (
    collection: string,
    docId: string,
    idToken: string
  ) => Promise<Record<string, any> | null>;
  db: DeveloperTeamDbAdapter;
  getExpectedCloudName?: () => string | undefined;
  resolveAuthDiagnostics?: (caller: MasterAdminVerifiedCaller) => Promise<Record<string, any>>;
  hasAdminDb?: boolean;
  now?: () => number;
}

class RouteHttpError extends Error {
  status: number;
  code: string;
  errors?: string[];

  constructor(status: number, code: string, message: string, errors?: string[]) {
    super(message);
    this.status = status;
    this.code = code;
    this.errors = errors;
  }
}

export async function runDeveloperTeamAtomic<T>(
  db: DeveloperTeamDbAdapter,
  callerIdToken: string,
  fn: (tx: DeveloperTeamTxContext) => Promise<T>
): Promise<T> {
  if (typeof db.runTransaction === 'function') {
    return db.runTransaction(callerIdToken, fn);
  }

  // Fallback for lightweight in-memory test adapters without runTransaction:
  // stage writes, commit source mutations + projection, and roll back source writes on error.
  const stagedSnapshots = new Map<string, { col: string; docId: string; prev: Record<string, any> | null }>();
  const stagedWrites: Array<{
    col: string;
    docId: string;
    mode: 'set' | 'patch';
    data: Record<string, any>;
  }> = [];

  const overlayKey = (col: string, docId: string) => `${col}::${docId}`;

  const getOverlay = async (col: string, docId: string): Promise<Record<string, any> | null> => {
    const base = await db.getDoc(col, docId, callerIdToken);
    let current = base ? { ...base } : null;
    for (const w of stagedWrites) {
      if (w.col !== col || w.docId !== docId) continue;
      current = w.mode === 'set' ? { ...w.data } : { ...(current || {}), ...w.data };
    }
    return current;
  };

  const tx: DeveloperTeamTxContext = {
    getDoc: getOverlay,
    listDocs: async (col, maxDocs = 200) => {
      const rows = await db.listDocs(col, callerIdToken, maxDocs);
      const map = new Map<string, Record<string, any>>();
      for (const r of rows) {
        map.set(r.id, { ...r.data });
      }
      for (const w of stagedWrites) {
        if (w.col !== col) continue;
        const prev = map.get(w.docId) || null;
        map.set(w.docId, w.mode === 'set' ? { ...w.data } : { ...(prev || {}), ...w.data });
      }
      return Array.from(map.entries()).map(([id, data]) => ({ id, data }));
    },
    setDoc: async (col, docId, data) => {
      const k = overlayKey(col, docId);
      if (!stagedSnapshots.has(k)) {
        const prev = await db.getDoc(col, docId, callerIdToken);
        stagedSnapshots.set(k, { col, docId, prev: prev ? structuredClone(prev) : null });
      }
      stagedWrites.push({ col, docId, mode: 'set', data: { ...data } });
    },
    patchDoc: async (col, docId, partialData) => {
      const k = overlayKey(col, docId);
      if (!stagedSnapshots.has(k)) {
        const prev = await db.getDoc(col, docId, callerIdToken);
        stagedSnapshots.set(k, { col, docId, prev: prev ? structuredClone(prev) : null });
      }
      stagedWrites.push({ col, docId, mode: 'patch', data: { ...partialData } });
    },
    addDoc: async (col, data) => {
      const docId = `log_${crypto.randomBytes(6).toString('hex')}`;
      stagedWrites.push({ col, docId, mode: 'set', data: { ...data } });
      return docId;
    },
  };

  const result = await fn(tx);

  const committed: Array<{ col: string; docId: string }> = [];
  try {
    for (const w of stagedWrites) {
      if (w.mode === 'patch' && typeof db.patchDoc === 'function') {
        await db.patchDoc(w.col, w.docId, w.data, callerIdToken);
      } else if (w.mode === 'patch') {
        const existing = (await db.getDoc(w.col, w.docId, callerIdToken)) || {};
        await db.setDoc(w.col, w.docId, { ...existing, ...w.data }, callerIdToken);
      } else {
        await db.setDoc(w.col, w.docId, w.data, callerIdToken);
      }
      committed.push({ col: w.col, docId: w.docId });
    }
  } catch (err) {
    // Best-effort rollback of any committed writes so source and projection never silently diverge
    const rolledBack = new Set<string>();
    for (let i = committed.length - 1; i >= 0; i -= 1) {
      const entry = committed[i];
      const k = overlayKey(entry.col, entry.docId);
      if (rolledBack.has(k)) continue;
      rolledBack.add(k);
      const snap = stagedSnapshots.get(k);
      if (!snap) continue;
      try {
        if (snap.prev === null) {
          if (typeof db.deleteDoc === 'function') {
            await db.deleteDoc(snap.col, snap.docId, callerIdToken);
          }
        } else {
          await db.setDoc(snap.col, snap.docId, snap.prev, callerIdToken);
        }
      } catch {
        // Ignore rollback errors
      }
    }
    throw err;
  }

  return result;
}

export async function rebuildAndPersistPublicTeamProjection(
  tx: DeveloperTeamTxContext,
  actorEmail: string,
  nowIso: string
): Promise<PublicDeveloperTeamMember[]> {
  const rows = await tx.listDocs(DEVELOPER_TEAM_MEMBERS_COLLECTION, 200);
  const parsedSources: DeveloperTeamMemberSource[] = [];
  for (const row of rows) {
    const parsed = parsePrivateTeamMemberDoc(row.id, row.data);
    if (parsed) {
      parsedSources.push(parsed);
    }
  }

  const projection = buildSortedPublicTeamProjection(parsedSources);
  const existingProfile = await tx.getDoc(
    DEVELOPER_PROFILE_COLLECTION,
    DEVELOPER_PROFILE_DOC_ID
  );

  if (existingProfile && typeof existingProfile === 'object') {
    const nextProfile: Record<string, any> = {
      ...existingProfile,
      teamMembers: projection,
      profileImage: null,
      updatedAt: nowIso,
      updatedBy: actorEmail,
    };
    if (!nextProfile.fullName) {
      nextProfile.fullName = INITIAL_DEVELOPER_PROFILE.fullName;
    }
    if (!nextProfile.professionalTitle) {
      nextProfile.professionalTitle = INITIAL_DEVELOPER_PROFILE.professionalTitle;
    }
    if (typeof nextProfile.published !== 'boolean') {
      nextProfile.published = true;
    }
    await tx.setDoc(DEVELOPER_PROFILE_COLLECTION, DEVELOPER_PROFILE_DOC_ID, nextProfile);
  } else {
    const initial = cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
    await tx.setDoc(DEVELOPER_PROFILE_COLLECTION, DEVELOPER_PROFILE_DOC_ID, {
      ...initial,
      teamMembers: projection,
      profileImage: null,
      updatedAt: nowIso,
      updatedBy: actorEmail,
    });
  }

  return projection;
}

export async function resolveAuthoritativePublicTeamProjection(
  db: DeveloperTeamDbAdapter,
  callerIdToken: string
): Promise<PublicDeveloperTeamMember[] | null> {
  const rows = await db.listDocs(DEVELOPER_TEAM_MEMBERS_COLLECTION, callerIdToken, 200);
  if (!Array.isArray(rows) || rows.length === 0) {
    return null;
  }
  const parsedSources: DeveloperTeamMemberSource[] = [];
  for (const row of rows) {
    const parsed = parsePrivateTeamMemberDoc(row.id, row.data);
    if (parsed) parsedSources.push(parsed);
  }
  return buildSortedPublicTeamProjection(parsedSources);
}

export function createDeveloperTeamRouter(options: CreateDeveloperTeamRouterOptions): Router {
  const router = express.Router();
  const {
    authenticate,
    getMasterAdminAuthDoc,
    db,
    getExpectedCloudName,
    resolveAuthDiagnostics,
    hasAdminDb = false,
    now = () => Date.now(),
  } = options;

  const requireMasterAdmin = async (
    req: Request,
    res: Response,
    forbiddenMessage: string
  ): Promise<MasterAdminVerifiedCaller | null> => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return null;
    }
    const verdict = await evaluateMasterAdminAuthorization({
      caller,
      getDoc: getMasterAdminAuthDoc,
      options: { forbiddenMessage },
    });
    if (!verdict.allowed) {
      res.status(verdict.statusCode).json({
        error: verdict.error || forbiddenMessage,
        code: verdict.code || 'FORBIDDEN',
      });
      return null;
    }
    return caller;
  };

  const handleRouteError = async (
    res: Response,
    caller: MasterAdminVerifiedCaller,
    err: unknown,
    scope: string,
    fallbackCode: string,
    fallbackMessage: string
  ) => {
    if (err instanceof RouteHttpError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        ...(err.errors ? { errors: err.errors } : {}),
      });
      return;
    }
    const msg = String((err as any)?.message || '');
    if (
      resolveAuthDiagnostics &&
      (msg.includes('(403)') || msg.toLowerCase().includes('permission'))
    ) {
      const diag = await resolveAuthDiagnostics(caller).catch(() => null);
      if (diag) {
        res.status(403).json({
          error:
            diag.blockingReason ||
            'Missing or insufficient permissions in Firestore security rules.',
          code: diag.blockingCode || 'PERMISSION_DENIED',
          uid: diag.uid,
          projectId: diag.projectId,
          firestoreMode: diag.firestoreMode,
          adminRecordPresent: diag.adminRecordPresent,
        });
        return;
      }
    }
    sendSanitizedApiError({
      res,
      err,
      scope,
      fallbackStatus: 500,
      fallbackCode,
      fallbackMessage,
    });
  };

  const recordAdminTeamAudit = async (
    tx: DeveloperTeamTxContext,
    action: string,
    actorEmail: string,
    details: string,
    nowIso: string
  ) => {
    if (typeof tx.addDoc !== 'function') return;
    await tx.addDoc('auditLogs', {
      action,
      performedBy: actorEmail,
      details,
      timestamp: nowIso,
      category: 'branding',
      status: 'success',
    });
  };

  // 1. List all team members (published, draft, and archived) for Master Admin ONLY
  router.get('/api/admin/developer-team', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(
      req,
      res,
      'Only active Master Admin can view private team member records.'
    );
    if (!caller) return;

    try {
      const rows = await db.listDocs(DEVELOPER_TEAM_MEMBERS_COLLECTION, caller.idToken, 200);
      const parsed: DeveloperTeamMemberSource[] = [];
      for (const row of rows) {
        const item = parsePrivateTeamMemberDoc(row.id, row.data);
        if (item) parsed.push(item);
      }
      res.json({
        members: sortAdminTeamMembers(parsed),
      });
    } catch (err) {
      await handleRouteError(
        res,
        caller,
        err,
        'admin.developerTeam.list',
        'DEVELOPER_TEAM_LIST_FAILED',
        'Failed to load team members.'
      );
    }
  });

  // 2. Create a new team member in developerTeamMembers & sync allowlisted public projection
  router.post('/api/admin/developer-team', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(
      req,
      res,
      'Only active Master Admin can add team members.'
    );
    if (!caller) return;

    const rawBody =
      req.body && typeof req.body === 'object' && req.body.member && typeof req.body.member === 'object'
        ? req.body.member
        : req.body;

    if (!rawBody || typeof rawBody !== 'object') {
      res.status(400).json({ error: 'Team member payload is required.', code: 'INVALID_PAYLOAD' });
      return;
    }

    const expectedCloudName = getExpectedCloudName?.();
    const validation = validateAndSanitizeTeamMemberInput(rawBody, {
      expectedCloudName,
      fallbackOrder: 0,
    });
    if (!validation.valid) {
      res.status(400).json({
        error: validation.errors[0] || 'Invalid team member fields.',
        errors: validation.errors,
        code: 'VALIDATION_FAILED',
      });
      return;
    }

    const actorEmail =
      String(caller.email || '').trim().toLowerCase() || 'hasnainbuilds724656@gmail.com';
    const nowIso = new Date(now()).toISOString();
    const generatedId =
      validation.sanitized.id ||
      `tm_${now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

    try {
      const result = await runDeveloperTeamAtomic(db, caller.idToken, async (tx) => {
        const existingRows = await tx.listDocs(DEVELOPER_TEAM_MEMBERS_COLLECTION, 200);
        const existingSameId = await tx.getDoc(DEVELOPER_TEAM_MEMBERS_COLLECTION, generatedId);
        if (existingSameId) {
          throw new RouteHttpError(
            409,
            'MEMBER_ALREADY_EXISTS',
            `A team member with ID "${generatedId}" already exists.`
          );
        }

        const nonArchivedCount = existingRows.filter(
          (r) => String(r.data?.status || '').toLowerCase() !== 'archived'
        ).length;
        if (nonArchivedCount >= MAX_TEAM_MEMBERS) {
          throw new RouteHttpError(
            400,
            'MAX_TEAM_MEMBERS_EXCEEDED',
            `Maximum of ${MAX_TEAM_MEMBERS} active/draft team members reached.`
          );
        }

        const computedOrder =
          rawBody.displayOrder === undefined || rawBody.displayOrder === null || rawBody.displayOrder === ''
            ? nonArchivedCount
            : validation.sanitized.displayOrder;

        const record: DeveloperTeamMemberSource = {
          id: generatedId,
          name: validation.sanitized.name,
          role: validation.sanitized.role,
          bio: validation.sanitized.bio,
          photoUrl: validation.sanitized.photoUrl,
          altText: validation.sanitized.altText,
          socialUrl: validation.sanitized.socialUrl,
          displayOrder: computedOrder,
          status: validation.sanitized.status,
          createdAt: nowIso,
          updatedAt: nowIso,
          createdBy: actorEmail,
          updatedBy: actorEmail,
          ...(validation.sanitized.status === 'archived'
            ? { archivedAt: nowIso, archivedBy: actorEmail }
            : {}),
        };

        await tx.setDoc(DEVELOPER_TEAM_MEMBERS_COLLECTION, generatedId, record);
        const publicProjection = await rebuildAndPersistPublicTeamProjection(
          tx,
          actorEmail,
          nowIso
        );
        await recordAdminTeamAudit(
          tx,
          record.status === 'published'
            ? 'Team Member Added & Published'
            : 'Team Member Added as Draft',
          actorEmail,
          `Added team member "${record.name}" (${record.role}) with status ${record.status}`,
          nowIso
        );
        return { member: record, publicProjection };
      });

      res.status(201).json({
        success: true,
        ...result,
      });
    } catch (err) {
      await handleRouteError(
        res,
        caller,
        err,
        'admin.developerTeam.create',
        'DEVELOPER_TEAM_CREATE_FAILED',
        'Failed to create team member.'
      );
    }
  });

  // 3. Reorder team members atomically & update public projection
  // NOTE: Registered BEFORE :memberId parameter routes so path matching stays explicit
  router.post('/api/admin/developer-team/reorder', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(
      req,
      res,
      'Only active Master Admin can reorder team members.'
    );
    if (!caller) return;

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const orderPairs: Array<{ id: string; displayOrder: number }> = [];

    if (Array.isArray(body.orders)) {
      for (const item of body.orders) {
        const id = sanitizeTeamMemberId(item?.id);
        const orderNum = Number(item?.displayOrder);
        if (!id || !Number.isInteger(orderNum) || orderNum < 0 || orderNum > 9999) {
          res.status(400).json({
            error: 'Each reorder entry requires a valid member id and non-negative integer displayOrder.',
            code: 'INVALID_REORDER_PAYLOAD',
          });
          return;
        }
        orderPairs.push({ id, displayOrder: orderNum });
      }
    } else if (Array.isArray(body.orderedIds)) {
      body.orderedIds.forEach((rawId: unknown, idx: number) => {
        const id = sanitizeTeamMemberId(rawId);
        if (id) {
          orderPairs.push({ id, displayOrder: idx });
        }
      });
    }

    if (orderPairs.length === 0) {
      res.status(400).json({
        error: 'Provide orderedIds or orders to reorder team members.',
        code: 'INVALID_REORDER_PAYLOAD',
      });
      return;
    }

    const actorEmail =
      String(caller.email || '').trim().toLowerCase() || 'hasnainbuilds724656@gmail.com';
    const nowIso = new Date(now()).toISOString();

    try {
      const result = await runDeveloperTeamAtomic(db, caller.idToken, async (tx) => {
        for (const pair of orderPairs) {
          const existing = await tx.getDoc(DEVELOPER_TEAM_MEMBERS_COLLECTION, pair.id);
          if (!existing) {
            throw new RouteHttpError(
              404,
              'MEMBER_NOT_FOUND',
              `Team member "${pair.id}" was not found.`
            );
          }
          const parsed = parsePrivateTeamMemberDoc(pair.id, existing);
          if (!parsed) {
            throw new RouteHttpError(
              400,
              'INVALID_MEMBER_RECORD',
              `Team member "${pair.id}" record is invalid.`
            );
          }
          await tx.setDoc(DEVELOPER_TEAM_MEMBERS_COLLECTION, pair.id, {
            ...parsed,
            displayOrder: pair.displayOrder,
            updatedAt: nowIso,
            updatedBy: actorEmail,
          });
        }

        const publicProjection = await rebuildAndPersistPublicTeamProjection(
          tx,
          actorEmail,
          nowIso
        );
        const updatedRows = await tx.listDocs(DEVELOPER_TEAM_MEMBERS_COLLECTION, 200);
        const members = sortAdminTeamMembers(
          updatedRows
            .map((r) => parsePrivateTeamMemberDoc(r.id, r.data))
            .filter((m): m is DeveloperTeamMemberSource => Boolean(m))
        );
        await recordAdminTeamAudit(
          tx,
          'Team Members Reordered',
          actorEmail,
          `Updated display order for ${orderPairs.length} team member(s)`,
          nowIso
        );
        return { members, publicProjection };
      });

      res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      await handleRouteError(
        res,
        caller,
        err,
        'admin.developerTeam.reorder',
        'DEVELOPER_TEAM_REORDER_FAILED',
        'Failed to reorder team members.'
      );
    }
  });

  // 4. Edit existing team member (update info, swap photo, publish, hide/unpublish, reorder)
  router.patch('/api/admin/developer-team/:memberId', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(
      req,
      res,
      'Only active Master Admin can update team members.'
    );
    if (!caller) return;

    const memberId = sanitizeTeamMemberId(req.params.memberId);
    if (!memberId) {
      res.status(400).json({ error: 'Valid team member ID is required.', code: 'INVALID_ID' });
      return;
    }

    const rawBody =
      req.body && typeof req.body === 'object' && req.body.member && typeof req.body.member === 'object'
        ? req.body.member
        : req.body;

    if (!rawBody || typeof rawBody !== 'object') {
      res.status(400).json({ error: 'Update payload is required.', code: 'INVALID_PAYLOAD' });
      return;
    }

    const actorEmail =
      String(caller.email || '').trim().toLowerCase() || 'hasnainbuilds724656@gmail.com';
    const nowIso = new Date(now()).toISOString();
    const expectedCloudName = getExpectedCloudName?.();

    try {
      const result = await runDeveloperTeamAtomic(db, caller.idToken, async (tx) => {
        const existingRaw = await tx.getDoc(DEVELOPER_TEAM_MEMBERS_COLLECTION, memberId);
        if (!existingRaw) {
          throw new RouteHttpError(404, 'MEMBER_NOT_FOUND', 'Team member not found.');
        }
        const existing = parsePrivateTeamMemberDoc(memberId, existingRaw);
        if (!existing) {
          throw new RouteHttpError(400, 'INVALID_MEMBER_RECORD', 'Existing member record is invalid.');
        }

        const mergedInput = {
          id: memberId,
          name: rawBody.name !== undefined ? rawBody.name : existing.name,
          role: rawBody.role !== undefined ? rawBody.role : existing.role,
          bio: rawBody.bio !== undefined ? rawBody.bio : existing.bio,
          photoUrl: rawBody.photoUrl !== undefined ? rawBody.photoUrl : existing.photoUrl,
          altText: rawBody.altText !== undefined ? rawBody.altText : existing.altText,
          socialUrl: rawBody.socialUrl !== undefined ? rawBody.socialUrl : existing.socialUrl,
          displayOrder:
            rawBody.displayOrder !== undefined ? rawBody.displayOrder : existing.displayOrder,
          status: rawBody.status !== undefined ? rawBody.status : existing.status,
        };

        const validation = validateAndSanitizeTeamMemberInput(mergedInput, {
          expectedCloudName,
          fallbackOrder: existing.displayOrder,
        });
        if (!validation.valid) {
          throw new RouteHttpError(
            400,
            'VALIDATION_FAILED',
            validation.errors[0] || 'Validation failed.',
            validation.errors
          );
        }

        const nextStatus = validation.sanitized.status;
        const updatedRecord: DeveloperTeamMemberSource = {
          id: memberId,
          name: validation.sanitized.name,
          role: validation.sanitized.role,
          bio: validation.sanitized.bio,
          photoUrl: validation.sanitized.photoUrl,
          altText: validation.sanitized.altText,
          socialUrl: validation.sanitized.socialUrl,
          displayOrder: validation.sanitized.displayOrder,
          status: nextStatus,
          createdAt: existing.createdAt || nowIso,
          updatedAt: nowIso,
          createdBy: existing.createdBy || actorEmail,
          updatedBy: actorEmail,
          ...(nextStatus === 'archived'
            ? {
                archivedAt: existing.archivedAt || nowIso,
                archivedBy: existing.archivedBy || actorEmail,
              }
            : {}),
        };

        await tx.setDoc(DEVELOPER_TEAM_MEMBERS_COLLECTION, memberId, updatedRecord);
        const publicProjection = await rebuildAndPersistPublicTeamProjection(
          tx,
          actorEmail,
          nowIso
        );
        await recordAdminTeamAudit(
          tx,
          existing.status !== nextStatus
            ? `Team Member Status Changed (${nextStatus})`
            : 'Team Member Updated',
          actorEmail,
          `Updated team member "${updatedRecord.name}" (${memberId}) · status: ${nextStatus}`,
          nowIso
        );
        return { member: updatedRecord, publicProjection };
      });

      res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      await handleRouteError(
        res,
        caller,
        err,
        'admin.developerTeam.update',
        'DEVELOPER_TEAM_UPDATE_FAILED',
        'Failed to update team member.'
      );
    }
  });

  // 5. Archive a team member (preserves private record while immediately removing from student view)
  router.post(
    '/api/admin/developer-team/:memberId/archive',
    async (req: Request, res: Response) => {
      const caller = await requireMasterAdmin(
        req,
        res,
        'Only active Master Admin can archive team members.'
      );
      if (!caller) return;

      const memberId = sanitizeTeamMemberId(req.params.memberId);
      if (!memberId) {
        res.status(400).json({ error: 'Valid team member ID is required.', code: 'INVALID_ID' });
        return;
      }

      const actorEmail =
        String(caller.email || '').trim().toLowerCase() || 'hasnainbuilds724656@gmail.com';
      const nowIso = new Date(now()).toISOString();

      try {
        const result = await runDeveloperTeamAtomic(db, caller.idToken, async (tx) => {
          const existingRaw = await tx.getDoc(DEVELOPER_TEAM_MEMBERS_COLLECTION, memberId);
          if (!existingRaw) {
            throw new RouteHttpError(404, 'MEMBER_NOT_FOUND', 'Team member not found.');
          }
          const existing = parsePrivateTeamMemberDoc(memberId, existingRaw);
          if (!existing) {
            throw new RouteHttpError(400, 'INVALID_MEMBER_RECORD', 'Existing member record is invalid.');
          }

          const archivedRecord: DeveloperTeamMemberSource = {
            ...existing,
            status: 'archived',
            updatedAt: nowIso,
            updatedBy: actorEmail,
            archivedAt: nowIso,
            archivedBy: actorEmail,
          };

          await tx.setDoc(DEVELOPER_TEAM_MEMBERS_COLLECTION, memberId, archivedRecord);
          const publicProjection = await rebuildAndPersistPublicTeamProjection(
            tx,
            actorEmail,
            nowIso
          );
          await recordAdminTeamAudit(
            tx,
            'Team Member Archived',
            actorEmail,
            `Archived team member "${archivedRecord.name}" (${memberId})`,
            nowIso
          );
          return { member: archivedRecord, publicProjection };
        });

        res.json({
          success: true,
          ...result,
        });
      } catch (err) {
        await handleRouteError(
          res,
          caller,
          err,
          'admin.developerTeam.archive',
          'DEVELOPER_TEAM_ARCHIVE_FAILED',
          'Failed to archive team member.'
        );
      }
    }
  );

  return router;
}
