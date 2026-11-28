import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
import {
  MAX_BACKUP_DOCUMENTS_PER_RESET,
  MAX_BACKUP_PAYLOAD_BYTES,
  PROTECTED_DATA_CATEGORIES,
  REAUTH_MAX_AGE_SECONDS,
  RESETTABLE_SCOPES,
  RESET_CONFIRMATION_PHRASE,
  RESET_OPERATION_TTL_SECONDS,
  ResettableScopeId,
  isMasterAdminEmailPolicy,
  isProtectedCollection,
  resolveCollectionsForScopes,
} from '../lib/systemResetPolicy';

export interface ResetVerifiedCaller {
  uid: string;
  email: string;
  emailVerified?: boolean;
  authTime?: number;
  signInProvider?: string;
  idToken: string;
}

export interface SystemResetDbAdapter {
  getDoc: (collection: string, docId: string, idToken: string) => Promise<Record<string, any> | null>;
  setDoc: (collection: string, docId: string, data: Record<string, any>, idToken: string) => Promise<void>;
  listDocs: (
    collection: string,
    idToken: string,
    maxDocs?: number
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  deleteDoc: (collection: string, docId: string, idToken: string) => Promise<void>;
  addDoc: (collection: string, data: Record<string, any>, idToken: string) => Promise<string>;
}

export interface ResetOperationRecord {
  operationId: string;
  challengeNonce: string;
  adminUid: string;
  adminEmail: string;
  selectedScopes: ResettableScopeId[];
  targetCollections: string[];
  reauthVerifiedAt: string;
  authTimeSeconds: number;
  signInProvider: string;
  createdAt: string;
  expiresAt: string;
  status:
    | 'authorized'
    | 'backup_verified'
    | 'executing'
    | 'completed'
    | 'partial_failure'
    | 'failed'
    | 'cancelled';
  executed: boolean;
  backupId: string | null;
  backupVerified: boolean;
  backupTimestamp: string | null;
  backupChecksum: string | null;
  backupDocumentCount: number;
  startedAt: string | null;
  completedAt: string | null;
  deletedCount: number;
  collectionsCleared: string[];
  collectionsFailed: string[];
  stages: Array<{ stage: string; status: string; timestamp: string; detail?: string }>;
  errorDetails: string | null;
}

export interface SystemResetRouterDeps {
  authenticate: (req: Request) => Promise<ResetVerifiedCaller | null>;
  db: SystemResetDbAdapter;
  now?: () => number;
}

export function computeBackupChecksumSha256(data: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

function isMasterAdminProfileAuthorized(
  profile: Record<string, any> | null,
  adminRecord: Record<string, any> | null
): { allowed: boolean; reason?: string } {
  if (adminRecord) {
    if (adminRecord.revoked === true || adminRecord.active === false || adminRecord.status === 'revoked') {
      return { allowed: false, reason: 'Master Admin authorization record has been revoked.' };
    }
  }

  if (profile) {
    if (profile.status === 'suspended' || profile.status === 'deleted' || profile.deleted === true) {
      return { allowed: false, reason: 'Account is suspended or deleted.' };
    }
    const role = String(profile.role || '').toLowerCase();
    const roles = Array.isArray(profile.roles)
      ? profile.roles.map((r: unknown) => String(r).toLowerCase())
      : [];
    const hasAdminRole = role === 'master_admin' || roles.includes('master_admin');
    if (role && !hasAdminRole) {
      return {
        allowed: false,
        reason: `Account role "${role}" does not hold active Master Admin authorization.`,
      };
    }
  }

  return { allowed: true };
}

export function createSystemResetRouter(deps: SystemResetRouterDeps) {
  const router = express.Router();
  const operationsCache = new Map<string, ResetOperationRecord>();
  const activeExecutionLocks = new Set<string>();
  const getNowMs = deps.now || (() => Date.now());

  async function requireMasterAdmin(req: Request, res: Response): Promise<ResetVerifiedCaller | null> {
    const caller = await deps.authenticate(req);
    if (!caller) {
      res.status(401).json({
        error: 'Authentication required for Danger Zone access.',
        code: 'UNAUTHENTICATED',
      });
      return null;
    }

    if (caller.emailVerified === false) {
      res.status(403).json({
        error: 'Verified email authentication is required.',
        code: 'EMAIL_NOT_VERIFIED',
      });
      return null;
    }

    if (!isMasterAdminEmailPolicy(caller.email)) {
      res.status(403).json({
        error: 'Forbidden: Only the authorized Master Administrator can access System Data Reset.',
        code: 'FORBIDDEN_NON_MASTER_ADMIN',
      });
      return null;
    }

    const emailSlug = caller.email.trim().toLowerCase().replace(/[@.]/g, '_');
    const [adminDoc, uidProfile, emailProfile] = await Promise.all([
      deps.db.getDoc('admins', caller.uid, caller.idToken).catch(() => null),
      deps.db.getDoc('users', caller.uid, caller.idToken).catch(() => null),
      deps.db.getDoc('users', emailSlug, caller.idToken).catch(() => null),
    ]);

    const effectiveProfile = uidProfile || emailProfile;
    const authDecision = isMasterAdminProfileAuthorized(effectiveProfile, adminDoc);
    if (!authDecision.allowed) {
      res.status(403).json({
        error: authDecision.reason || 'Master Admin authorization denied.',
        code: 'AUTHORIZATION_REVOKED',
      });
      return null;
    }

    return caller;
  }

  function requireRecentReauth(caller: ResetVerifiedCaller, res: Response): boolean {
    if (typeof caller.authTime !== 'number' || !Number.isFinite(caller.authTime) || caller.authTime <= 0) {
      res.status(401).json({
        error: 'Recent password or provider re-authentication is required before proceeding.',
        code: 'REAUTH_REQUIRED',
      });
      return false;
    }

    const nowSec = Math.floor(getNowMs() / 1000);
    const ageSec = nowSec - caller.authTime;
    if (ageSec < -30 || ageSec > REAUTH_MAX_AGE_SECONDS) {
      res.status(401).json({
        error: 'Your authentication session is too old for this destructive operation. Please re-authenticate now.',
        code: 'REAUTH_EXPIRED',
        maxAgeSeconds: REAUTH_MAX_AGE_SECONDS,
      });
      return false;
    }

    return true;
  }

  async function loadOperation(
    operationId: string,
    idToken: string
  ): Promise<ResetOperationRecord | null> {
    const cleanId = (operationId || '').trim();
    if (!cleanId) return null;
    const cached = operationsCache.get(cleanId);
    if (cached) return cached;
    const docData = await deps.db.getDoc('systemResetOperations', cleanId, idToken).catch(() => null);
    if (!docData) return null;
    const op = docData as ResetOperationRecord;
    operationsCache.set(cleanId, op);
    return op;
  }

  async function persistOperation(op: ResetOperationRecord, idToken: string): Promise<void> {
    operationsCache.set(op.operationId, op);
    await deps.db.setDoc('systemResetOperations', op.operationId, op, idToken);
  }

  async function appendAuditEvent(
    caller: ResetVerifiedCaller,
    action: string,
    details: string,
    status: 'success' | 'warning' | 'error'
  ): Promise<void> {
    try {
      await deps.db.addDoc(
        'auditLogs',
        {
          action,
          performedBy: caller.email,
          performedByUid: caller.uid,
          details,
          timestamp: new Date(getNowMs()).toISOString(),
          category: 'security',
          status,
        },
        caller.idToken
      );
    } catch {
      // Non-fatal if audit collection write hits transient error; primary operation record persists
    }
  }

  // 1. Gate 1 Inspection (Read-Only)
  router.get('/inspect', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;

    const resettableScopes = await Promise.all(
      RESETTABLE_SCOPES.map(async (scope) => {
        const collectionBreakdown: Array<{ collection: string; count: number }> = [];
        let totalCount = 0;

        for (const col of scope.collections) {
          try {
            const docs = await deps.db.listDocs(col, caller.idToken, MAX_BACKUP_DOCUMENTS_PER_RESET);
            collectionBreakdown.push({ collection: col, count: docs.length });
            totalCount += docs.length;
          } catch {
            collectionBreakdown.push({ collection: col, count: 0 });
          }
        }

        return {
          id: scope.id,
          label: scope.label,
          description: scope.description,
          recomputableFromSource: scope.recomputableFromSource,
          collections: collectionBreakdown,
          totalDocuments: totalCount,
        };
      })
    );

    res.json({
      authorized: true,
      adminUid: caller.uid,
      adminEmail: caller.email,
      signInProvider: caller.signInProvider || 'password',
      authTime: caller.authTime || null,
      reauthWindowSeconds: REAUTH_MAX_AGE_SECONDS,
      operationTtlSeconds: RESET_OPERATION_TTL_SECONDS,
      requiredConfirmationPhrase: RESET_CONFIRMATION_PHRASE,
      resettableScopes,
      protectedCategories: PROTECTED_DATA_CATEGORIES,
    });
  });

  // 2. Gate 2 Authorization Challenge Creation (Requires Recent Re-Auth)
  router.post('/authorize', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;
    if (!requireRecentReauth(caller, res)) return;

    const resolved = resolveCollectionsForScopes(req.body?.selectedScopes);
    if (!resolved.valid) {
      res.status(400).json({
        error: resolved.error || 'Invalid reset scope selection.',
        code: 'INVALID_RESET_SCOPE',
      });
      return;
    }

    const nowMs = getNowMs();
    const operationId = `rst_${nowMs}_${crypto.randomBytes(6).toString('hex')}`;
    const challengeNonce = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(nowMs + RESET_OPERATION_TTL_SECONDS * 1000).toISOString();
    const createdAt = new Date(nowMs).toISOString();

    const op: ResetOperationRecord = {
      operationId,
      challengeNonce,
      adminUid: caller.uid,
      adminEmail: caller.email,
      selectedScopes: resolved.scopes,
      targetCollections: resolved.collections,
      reauthVerifiedAt: new Date((caller.authTime || Math.floor(nowMs / 1000)) * 1000).toISOString(),
      authTimeSeconds: caller.authTime || Math.floor(nowMs / 1000),
      signInProvider: caller.signInProvider || 'password',
      createdAt,
      expiresAt,
      status: 'authorized',
      executed: false,
      backupId: null,
      backupVerified: false,
      backupTimestamp: null,
      backupChecksum: null,
      backupDocumentCount: 0,
      startedAt: null,
      completedAt: null,
      deletedCount: 0,
      collectionsCleared: [],
      collectionsFailed: [],
      stages: [
        {
          stage: 'authorization_granted',
          status: 'completed',
          timestamp: createdAt,
          detail: `Re-authenticated (${caller.signInProvider || 'password'}) for scopes: ${resolved.scopes.join(', ')}`,
        },
      ],
      errorDetails: null,
    };

    try {
      await persistOperation(op, caller.idToken);
      await appendAuditEvent(
        caller,
        'System Reset Operation Authorized',
        `Operation ${operationId} authorized after fresh re-authentication for scopes: ${resolved.scopes.join(', ')}`,
        'warning'
      );

      res.json({
        operationId: op.operationId,
        challengeNonce: op.challengeNonce,
        expiresAt: op.expiresAt,
        reauthVerifiedAt: op.reauthVerifiedAt,
        selectedScopes: op.selectedScopes,
        targetCollections: op.targetCollections,
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to persist reset authorization challenge.',
        code: 'AUTHORIZATION_PERSIST_FAILED',
      });
    }
  });

  // 3. Mandatory Pre-Reset Backup Creation & Verification
  router.post('/backup', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;
    if (!requireRecentReauth(caller, res)) return;

    const { operationId, challengeNonce } = req.body || {};
    const op = await loadOperation(String(operationId || ''), caller.idToken);
    if (!op) {
      res.status(404).json({ error: 'Reset operation not found.', code: 'OPERATION_NOT_FOUND' });
      return;
    }
    if (op.adminUid !== caller.uid || op.challengeNonce !== challengeNonce) {
      res.status(403).json({ error: 'Invalid operation credentials.', code: 'CHALLENGE_MISMATCH' });
      return;
    }
    if (getNowMs() > new Date(op.expiresAt).getTime()) {
      res.status(410).json({ error: 'Reset authorization expired. Please restart from Gate 1.', code: 'OPERATION_EXPIRED' });
      return;
    }
    if (op.status === 'cancelled') {
      res.status(409).json({ error: 'Reset operation was cancelled.', code: 'OPERATION_CANCELLED' });
      return;
    }
    if (op.executed || op.status === 'completed' || op.status === 'executing') {
      res.status(409).json({ error: 'Reset operation has already been executed.', code: 'ALREADY_EXECUTED' });
      return;
    }

    const nowIso = new Date(getNowMs()).toISOString();
    const backupId = `bkp_${getNowMs()}_${crypto.randomBytes(6).toString('hex')}`;
    const snapshotData: Record<string, Array<Record<string, any>>> = {};
    let totalDocs = 0;

    try {
      for (const col of op.targetCollections) {
        if (isProtectedCollection(col)) {
          throw new Error(`Protected collection "${col}" cannot be targeted.`);
        }
        const docs = await deps.db.listDocs(col, caller.idToken, MAX_BACKUP_DOCUMENTS_PER_RESET + 1);
        totalDocs += docs.length;
        if (totalDocs > MAX_BACKUP_DOCUMENTS_PER_RESET) {
          res.status(413).json({
            error: `Backup size exceeds safe single-snapshot document bound (${MAX_BACKUP_DOCUMENTS_PER_RESET} docs). Abort reset and export via GCP Firestore Export before clearing large datasets.`,
            code: 'BACKUP_TOO_LARGE',
          });
          return;
        }
        snapshotData[col] = docs.map((d) => ({ id: d.id, ...d.data }));
      }

      const serializedBytes = Buffer.byteLength(JSON.stringify(snapshotData), 'utf8');
      if (serializedBytes > MAX_BACKUP_PAYLOAD_BYTES) {
        res.status(413).json({
          error: 'Backup payload exceeds 750 KB Firestore safety bound. Abort reset and use managed GCP Firestore export.',
          code: 'BACKUP_PAYLOAD_TOO_LARGE',
        });
        return;
      }

      const checksumSha256 = computeBackupChecksumSha256(snapshotData);
      const backupRecord = {
        backupId,
        operationId: op.operationId,
        createdAt: nowIso,
        createdByUid: caller.uid,
        createdByEmail: caller.email,
        scopes: op.selectedScopes,
        collections: op.targetCollections,
        documentCount: totalDocs,
        checksumSha256,
        data: snapshotData,
      };

      await deps.db.setDoc('system_pre_reset_backup', backupId, backupRecord, caller.idToken);
      const verifiedReadBack = await deps.db.getDoc('system_pre_reset_backup', backupId, caller.idToken);

      if (
        !verifiedReadBack ||
        verifiedReadBack.checksumSha256 !== checksumSha256 ||
        verifiedReadBack.operationId !== op.operationId
      ) {
        op.backupVerified = false;
        op.errorDetails = 'Pre-reset backup verification read-back failed.';
        op.stages.push({
          stage: 'backup_verification',
          status: 'failed',
          timestamp: nowIso,
          detail: 'Read-back checksum mismatch.',
        });
        await persistOperation(op, caller.idToken).catch(() => {});

        res.status(500).json({
          error: 'Pre-reset backup could not be verified. Reset execution is blocked.',
          code: 'BACKUP_VERIFICATION_FAILED',
        });
        return;
      }

      op.status = 'backup_verified';
      op.backupId = backupId;
      op.backupVerified = true;
      op.backupTimestamp = nowIso;
      op.backupChecksum = checksumSha256;
      op.backupDocumentCount = totalDocs;
      op.stages.push({
        stage: 'backup_verification',
        status: 'completed',
        timestamp: nowIso,
        detail: `Backup ${backupId} verified (${totalDocs} docs, SHA-256 ${checksumSha256.slice(0, 12)}...).`,
      });
      await persistOperation(op, caller.idToken);

      res.json({
        backupId,
        backupTimestamp: nowIso,
        documentCount: totalDocs,
        checksumSha256,
        backupPayload: backupRecord,
      });
    } catch (err: any) {
      op.backupVerified = false;
      op.errorDetails = err?.message || 'Backup creation failed.';
      op.stages.push({
        stage: 'backup_verification',
        status: 'failed',
        timestamp: nowIso,
        detail: op.errorDetails || undefined,
      });
      await persistOperation(op, caller.idToken).catch(() => {});

      res.status(500).json({
        error: err?.message || 'Failed to create verified pre-reset backup. Reset aborted.',
        code: 'BACKUP_FAILED',
      });
    }
  });

  // 4. Gate 4 — Final Verification & Execution
  router.post('/execute', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;
    if (!requireRecentReauth(caller, res)) return;

    const { operationId, challengeNonce, backupId, confirmationPhrase } = req.body || {};
    const cleanOpId = String(operationId || '').trim();

    if (confirmationPhrase !== RESET_CONFIRMATION_PHRASE) {
      res.status(400).json({
        error: `Exact confirmation phrase "${RESET_CONFIRMATION_PHRASE}" is required.`,
        code: 'INVALID_CONFIRMATION_PHRASE',
      });
      return;
    }

    const op = await loadOperation(cleanOpId, caller.idToken);
    if (!op) {
      res.status(404).json({ error: 'Reset operation not found.', code: 'OPERATION_NOT_FOUND' });
      return;
    }
    if (op.adminUid !== caller.uid || op.challengeNonce !== challengeNonce) {
      res.status(403).json({ error: 'Invalid operation credentials.', code: 'CHALLENGE_MISMATCH' });
      return;
    }
    if (getNowMs() > new Date(op.expiresAt).getTime()) {
      res.status(410).json({
        error: 'Reset authorization expired before execution. Please re-authenticate and restart.',
        code: 'OPERATION_EXPIRED',
      });
      return;
    }
    if (op.status === 'cancelled') {
      res.status(409).json({
        error: 'Reset operation was cancelled and cannot be executed.',
        code: 'OPERATION_CANCELLED',
      });
      return;
    }
    if (activeExecutionLocks.has(cleanOpId) || op.status === 'executing') {
      res.status(409).json({
        error: 'Reset execution is already in progress. Do not resubmit.',
        code: 'OPERATION_IN_PROGRESS',
      });
      return;
    }
    if (op.executed || op.status === 'completed') {
      res.status(409).json({
        error: 'This reset operation has already been executed.',
        code: 'ALREADY_EXECUTED',
      });
      return;
    }
    if (op.status === 'partial_failure' || op.status === 'failed') {
      res.status(409).json({
        error: 'This operation encountered an execution failure. Inspect operation status instead of blindly restarting.',
        code: 'OPERATION_INTERRUPTED',
      });
      return;
    }
    if (op.status !== 'backup_verified' || !op.backupVerified || !op.backupId || op.backupId !== backupId) {
      res.status(412).json({
        error: 'Verified pre-reset backup is required before execution.',
        code: 'BACKUP_REQUIRED',
      });
      return;
    }

    // Re-verify backup still exists and matches checksum
    const backupDoc = await deps.db.getDoc('system_pre_reset_backup', op.backupId, caller.idToken).catch(() => null);
    if (!backupDoc || backupDoc.checksumSha256 !== op.backupChecksum || backupDoc.operationId !== op.operationId) {
      res.status(412).json({
        error: 'Verified backup archive could not be validated immediately prior to execution. Reset aborted.',
        code: 'BACKUP_MISSING_OR_CORRUPT',
      });
      return;
    }

    // Re-verify every target collection is strictly non-protected
    for (const col of op.targetCollections) {
      if (isProtectedCollection(col)) {
        res.status(400).json({
          error: `Blocked attempt to reset protected collection "${col}".`,
          code: 'PROTECTED_COLLECTION_BLOCKED',
        });
        return;
      }
    }

    activeExecutionLocks.add(cleanOpId);
    const startedAt = new Date(getNowMs()).toISOString();
    op.status = 'executing';
    op.startedAt = startedAt;
    op.stages.push({
      stage: 'execution_started',
      status: 'in_progress',
      timestamp: startedAt,
      detail: `Clearing scopes: ${op.selectedScopes.join(', ')}`,
    });

    let deletedCount = 0;
    const collectionsCleared: string[] = [];
    const collectionsFailed: string[] = [];

    try {
      await persistOperation(op, caller.idToken);

      for (const col of op.targetCollections) {
        try {
          const docs = await deps.db.listDocs(col, caller.idToken, MAX_BACKUP_DOCUMENTS_PER_RESET);
          for (const item of docs) {
            await deps.db.deleteDoc(col, item.id, caller.idToken);
            deletedCount++;
          }
          collectionsCleared.push(col);
          op.stages.push({
            stage: `clear_${col}`,
            status: 'completed',
            timestamp: new Date(getNowMs()).toISOString(),
            detail: `Removed ${docs.length} document(s) from ${col}.`,
          });

          // If cached_aggregates was cleared, immediately rebuild real aggregate counts from preserved users
          if (col === 'aggregates') {
            const remainingUsers = await deps.db.listDocs('users', caller.idToken, 5000).catch(() => []);
            const activeUsers = remainingUsers.filter((u) => !u.data?.deleted);
            const verifiedAccounts = activeUsers.filter((u) => Boolean(u.data?.emailVerified)).length;
            const studentCount = activeUsers.filter(
              (u) => u.data?.role === 'student' || (Array.isArray(u.data?.roles) && u.data.roles.includes('student'))
            ).length;
            const crCount = activeUsers.filter(
              (u) => u.data?.crStatus === 'active' && u.data?.role !== 'teacher' && u.data?.teacherStatus !== 'revoked'
            ).length;
            const teacherCount = activeUsers.filter(
              (u) => u.data?.role === 'teacher' && u.data?.teacherStatus === 'active'
            ).length;
            const adminCount = activeUsers.filter((u) => u.data?.role === 'master_admin').length;

            await deps.db.setDoc(
              'aggregates',
              'userStats',
              {
                totalAccounts: activeUsers.length,
                verifiedAccounts,
                unverifiedAccounts: Math.max(0, activeUsers.length - verifiedAccounts),
                studentCount,
                crCount,
                teacherCount,
                adminCount,
                lastReconciledAt: new Date(getNowMs()).toISOString(),
              },
              caller.idToken
            );
          }
        } catch (colErr: any) {
          collectionsFailed.push(col);
          throw new Error(
            `Failed while clearing "${col}": ${colErr?.message || 'Firestore write error'}`
          );
        }
      }

      const completedAt = new Date(getNowMs()).toISOString();
      op.status = 'completed';
      op.executed = true;
      op.completedAt = completedAt;
      op.deletedCount = deletedCount;
      op.collectionsCleared = collectionsCleared;
      op.collectionsFailed = [];
      op.errorDetails = null;
      op.stages.push({
        stage: 'execution_completed',
        status: 'completed',
        timestamp: completedAt,
        detail: `Reset completed. Deleted ${deletedCount} operational document(s); all protected records preserved.`,
      });
      await persistOperation(op, caller.idToken);

      await appendAuditEvent(
        caller,
        'System Operational Data Reset Completed',
        `Operation ${op.operationId} cleared ${deletedCount} document(s) in [${collectionsCleared.join(', ')}]. Backup: ${op.backupId}. Protected academic, identity, and media records preserved.`,
        'warning'
      );

      res.json({
        success: true,
        operationId: op.operationId,
        status: 'completed',
        backupId: op.backupId,
        backupChecksum: op.backupChecksum,
        startedAt: op.startedAt,
        completedAt,
        deletedCount,
        scopesAffected: op.selectedScopes,
        collectionsCleared,
        preservedCategories: PROTECTED_DATA_CATEGORIES.map((c) => c.label),
      });
    } catch (execErr: any) {
      const failedAt = new Date(getNowMs()).toISOString();
      op.status = deletedCount > 0 || collectionsCleared.length > 0 ? 'partial_failure' : 'failed';
      op.executed = false;
      op.completedAt = failedAt;
      op.deletedCount = deletedCount;
      op.collectionsCleared = collectionsCleared;
      op.collectionsFailed = collectionsFailed;
      op.errorDetails = execErr?.message || 'Reset execution failed.';
      op.stages.push({
        stage: 'execution_failed',
        status: 'failed',
        timestamp: failedAt,
        detail: op.errorDetails || undefined,
      });
      await persistOperation(op, caller.idToken).catch(() => {});

      await appendAuditEvent(
        caller,
        'System Operational Data Reset Interrupted / Failed',
        `Operation ${op.operationId} ended with status ${op.status}. Backup ID: ${op.backupId}. Error: ${op.errorDetails}`,
        'error'
      );

      res.status(500).json({
        success: false,
        error: op.errorDetails,
        code: 'RESET_EXECUTION_FAILED',
        operationId: op.operationId,
        status: op.status,
        backupId: op.backupId,
        deletedCount,
        collectionsCleared,
        collectionsFailed,
        recoveryInstructions: `Use verified Backup Reference "${op.backupId}" to restore any partially cleared operational records before initiating a new reset.`,
      });
    } finally {
      activeExecutionLocks.delete(cleanOpId);
    }
  });

  // 5. Inspect Operation Status (For Interrupted / Partial Failure Recovery)
  router.get('/status/:operationId', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;

    const op = await loadOperation(String(req.params.operationId || ''), caller.idToken);
    if (!op) {
      res.status(404).json({ error: 'Reset operation not found.', code: 'OPERATION_NOT_FOUND' });
      return;
    }
    if (op.adminUid !== caller.uid) {
      res.status(403).json({ error: 'Forbidden.', code: 'FORBIDDEN' });
      return;
    }

    const { challengeNonce: _redacted, ...safeView } = op;
    res.json(safeView);
  });

  // 6. Cancel Pending Operation Explicitly
  router.post('/cancel', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;

    const op = await loadOperation(String(req.body?.operationId || ''), caller.idToken);
    if (!op) {
      res.status(404).json({ error: 'Reset operation not found.', code: 'OPERATION_NOT_FOUND' });
      return;
    }
    if (op.adminUid !== caller.uid) {
      res.status(403).json({ error: 'Forbidden.', code: 'FORBIDDEN' });
      return;
    }
    if (op.status === 'executing' || op.status === 'completed') {
      res.status(409).json({
        error: 'Cannot cancel an operation that is already executing or completed.',
        code: 'CANNOT_CANCEL',
      });
      return;
    }

    const nowIso = new Date(getNowMs()).toISOString();
    op.status = 'cancelled';
    op.completedAt = nowIso;
    op.stages.push({
      stage: 'cancelled_by_admin',
      status: 'completed',
      timestamp: nowIso,
      detail: 'Operation cancelled prior to execution.',
    });
    await persistOperation(op, caller.idToken);

    res.json({ success: true, operationId: op.operationId, status: 'cancelled' });
  });

  return router;
}
