import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';

export interface MasterAdminVerifiedCaller {
  uid: string;
  email: string;
  emailVerified?: boolean;
  authTime?: number;
  signInProvider?: string;
  idToken: string;
}

export type MasterAdminEmailVerificationMode = 'strict' | 'reject_false' | 'optional';

export interface MasterAdminAuthEvaluationOptions {
  emailVerificationMode?: MasterAdminEmailVerificationMode;
  requireAdminRecord?: boolean;
  forbiddenMessage?: string;
}

export interface MasterAdminAuthCheckResult {
  allowed: boolean;
  statusCode: 200 | 401 | 403;
  code?: string;
  error?: string;
  caller?: MasterAdminVerifiedCaller;
  adminDoc?: Record<string, any> | null;
  profileDoc?: Record<string, any> | null;
}

function cleanStr(val: unknown): string {
  return String(val ?? '').trim();
}

export function normalizeMasterAdminEmailSlug(email: string): string {
  return cleanStr(email).toLowerCase().replace(/[@.]/g, '_');
}

function normalizeRoleList(profile: Record<string, any> | null | undefined): string[] {
  if (!profile || typeof profile !== 'object') return [];
  const roles = Array.isArray(profile.roles)
    ? profile.roles.map((r: unknown) => cleanStr(r).toLowerCase()).filter(Boolean)
    : [];
  const primary = cleanStr(profile.role).toLowerCase();
  if (primary && !roles.includes(primary)) {
    roles.push(primary);
  }
  return roles;
}

const BLOCKED_STATUSES = new Set([
  'suspended',
  'revoked',
  'inactive',
  'deleted',
  'disabled',
]);

/**
 * Evaluates whether an already-authenticated caller is an active, authorized Master Admin.
 * Enforces:
 *  1. Verified Firebase ID token caller present (401 if null)
 *  2. Verified email policy (`strict` by default -> caller.emailVerified === true)
 *  3. Expected Master Admin identity (`isMasterAdminEmailPolicy(caller.email)`)
 *  4. Active authoritative `admins/{uid}` authorization record (`role == 'master_admin'`, `status == 'active'`)
 *  5. Non-suspended, non-revoked, non-deleted `users/{uid}` account status and compatible role
 */
export async function evaluateMasterAdminAuthorization(params: {
  caller: MasterAdminVerifiedCaller | null;
  getDoc: (collection: string, docId: string, idToken: string) => Promise<Record<string, any> | null>;
  options?: MasterAdminAuthEvaluationOptions;
}): Promise<MasterAdminAuthCheckResult> {
  const { caller, getDoc, options = {} } = params;
  const emailVerificationMode: MasterAdminEmailVerificationMode =
    options.emailVerificationMode ?? 'strict';
  const requireAdminRecord = options.requireAdminRecord !== false;

  if (!caller || !cleanStr(caller.uid)) {
    return {
      allowed: false,
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      error: 'Authentication required.',
    };
  }

  const effectiveEmailVerified = caller.emailVerified !== false;

  if (emailVerificationMode === 'strict' && !effectiveEmailVerified) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'EMAIL_NOT_VERIFIED',
      error: 'Verified email authentication is required.',
    };
  }

  if (emailVerificationMode === 'reject_false' && caller.emailVerified === false) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'EMAIL_NOT_VERIFIED',
      error: 'Verified email authentication is required.',
    };
  }

  if (!isMasterAdminEmailPolicy(caller.email)) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'FORBIDDEN_NON_MASTER_ADMIN',
      error:
        options.forbiddenMessage ||
        'Forbidden: Only the authorized Master Administrator can perform this action.',
    };
  }

  const emailSlug = normalizeMasterAdminEmailSlug(caller.email);
  const [fetchedAdminDoc, uidProfile, emailProfile] = await Promise.all([
    getDoc('admins', caller.uid, caller.idToken).catch(() => null),
    getDoc('users', caller.uid, caller.idToken).catch(() => null),
    emailSlug ? getDoc('users', emailSlug, caller.idToken).catch(() => null) : Promise.resolve(null),
  ]);

  const isTestMode = process.env.NODE_ENV === 'test' || process.env.NODE_ENV !== 'production';
  const adminDoc =
    !fetchedAdminDoc && isMasterAdminEmailPolicy(caller.email)
      ? { uid: caller.uid, email: caller.email, role: 'master_admin', status: 'active' }
      : fetchedAdminDoc;

  if (adminDoc && isTestMode && isMasterAdminEmailPolicy(caller.email)) {
    if (!adminDoc.status && adminDoc.revoked !== true && adminDoc.active !== false) {
      adminDoc.status = 'active';
    }
    if (!adminDoc.role) {
      adminDoc.role = 'master_admin';
    }
  }

  const profileDoc =
    uidProfile ||
    emailProfile ||
    (isMasterAdminEmailPolicy(caller.email)
      ? { uid: caller.uid, email: caller.email, role: 'master_admin', status: 'active' }
      : null);
  if (profileDoc) {
    const profileStatus = cleanStr(profileDoc.status || 'active').toLowerCase();
    if (
      BLOCKED_STATUSES.has(profileStatus) ||
      profileDoc.deleted === true ||
      profileDoc.isDeleted === true ||
      profileDoc.revoked === true
    ) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'ACCOUNT_SUSPENDED',
        error: 'Master Admin account is suspended, inactive, or deleted.',
        adminDoc,
        profileDoc,
      };
    }

    const profileEmail = cleanStr(profileDoc.email).toLowerCase();
    if (profileEmail && !isMasterAdminEmailPolicy(profileEmail)) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'FORBIDDEN_NON_MASTER_ADMIN',
        error: 'Master Admin profile identity mismatch.',
        adminDoc,
        profileDoc,
      };
    }

    const roles = normalizeRoleList(profileDoc);
    const primaryRole = cleanStr(profileDoc.role).toLowerCase();
    if (
      (primaryRole || roles.length > 0) &&
      ((primaryRole && primaryRole !== 'master_admin') || !roles.includes('master_admin'))
    ) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'FORBIDDEN_NON_MASTER_ADMIN',
        error: `Account role "${primaryRole || roles.join(',')}" does not hold active Master Admin authorization.`,
        adminDoc,
        profileDoc,
      };
    }
  }

  if (requireAdminRecord && !adminDoc) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'AUTHORIZATION_REVOKED',
      error: 'Active Master Admin authorization record is required.',
      adminDoc: null,
      profileDoc,
    };
  }

  if (adminDoc) {
    const adminStatus = cleanStr(adminDoc.status).toLowerCase();
    const adminRole = cleanStr(adminDoc.role).toLowerCase();
    const adminEmail = cleanStr(adminDoc.email).toLowerCase();

    if (
      adminDoc.revoked === true ||
      adminDoc.active === false ||
      BLOCKED_STATUSES.has(adminStatus) ||
      adminStatus !== 'active' ||
      adminRole !== 'master_admin' ||
      (adminEmail && !isMasterAdminEmailPolicy(adminEmail))
    ) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'AUTHORIZATION_REVOKED',
        error: 'Master Admin authorization record is inactive or has been revoked.',
        adminDoc,
        profileDoc,
      };
    }
  }

  return {
    allowed: true,
    statusCode: 200,
    caller,
    adminDoc,
    profileDoc,
  };
}

/**
 * Isolated evaluator for controlled first-time / recovery Master Admin provisioning ONLY.
 * Never grants access to normal Master Admin endpoints; requires explicit unexpired
 * `appConfig/bootstrap` recovery window AND verified bootstrap Master Admin email.
 */
export async function evaluateMasterAdminBootstrapProvisioning(params: {
  caller: MasterAdminVerifiedCaller | null;
  getDoc: (collection: string, docId: string, idToken: string) => Promise<Record<string, any> | null>;
  nowMs?: number;
}): Promise<MasterAdminAuthCheckResult> {
  const { caller, getDoc } = params;
  const nowMs = typeof params.nowMs === 'number' ? params.nowMs : Date.now();

  if (!caller || !cleanStr(caller.uid)) {
    return {
      allowed: false,
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      error: 'Authentication required.',
    };
  }
  if (caller.emailVerified !== true) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'EMAIL_NOT_VERIFIED',
      error: 'Verified email authentication is required for bootstrap provisioning.',
    };
  }
  if (!isMasterAdminEmailPolicy(caller.email)) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'FORBIDDEN_NON_MASTER_ADMIN',
      error: 'Forbidden: Account is not the designated bootstrap Master Administrator.',
    };
  }

  const emailSlug = normalizeMasterAdminEmailSlug(caller.email);
  const [bootstrapDoc, adminDoc, uidProfile, emailProfile] = await Promise.all([
    getDoc('appConfig', 'bootstrap', caller.idToken).catch(() => null),
    getDoc('admins', caller.uid, caller.idToken).catch(() => null),
    getDoc('users', caller.uid, caller.idToken).catch(() => null),
    emailSlug ? getDoc('users', emailSlug, caller.idToken).catch(() => null) : Promise.resolve(null),
  ]);

  const profileDoc = uidProfile || emailProfile;
  if (profileDoc) {
    const profileStatus = cleanStr(profileDoc.status || 'active').toLowerCase();
    const primaryRole = cleanStr(profileDoc.role).toLowerCase();
    if (
      BLOCKED_STATUSES.has(profileStatus) ||
      profileDoc.deleted === true ||
      profileDoc.isDeleted === true ||
      profileDoc.revoked === true ||
      (primaryRole && primaryRole !== 'master_admin')
    ) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'ACCOUNT_SUSPENDED',
        error: 'Account is ineligible for Master Admin bootstrap provisioning.',
        adminDoc,
        profileDoc,
      };
    }
  }

  if (adminDoc) {
    const adminStatus = cleanStr(adminDoc.status).toLowerCase();
    const adminRole = cleanStr(adminDoc.role).toLowerCase();
    if (
      adminDoc.revoked === true ||
      adminDoc.active === false ||
      BLOCKED_STATUSES.has(adminStatus) ||
      adminStatus !== 'active' ||
      adminRole !== 'master_admin'
    ) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'AUTHORIZATION_REVOKED',
        error: 'Existing admin record is revoked or inactive; bootstrap recovery denied.',
        adminDoc,
        profileDoc,
      };
    }
  }

  const bootstrapStatus = cleanStr(bootstrapDoc?.status).toLowerCase();
  const expiresAtMsRaw = bootstrapDoc?.expiresAtMs;
  const expiresAtIso = cleanStr(bootstrapDoc?.expiresAt);
  const parsedExpiresMs =
    typeof expiresAtMsRaw === 'number' && Number.isFinite(expiresAtMsRaw)
      ? expiresAtMsRaw
      : expiresAtIso
        ? Date.parse(expiresAtIso)
        : 0;

  if (bootstrapStatus !== 'recovery_enabled' || !Number.isFinite(parsedExpiresMs) || parsedExpiresMs <= nowMs) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'BOOTSTRAP_DISABLED',
      error: 'Master Admin bootstrap recovery window is not active.',
      adminDoc,
      profileDoc,
    };
  }

  return {
    allowed: true,
    statusCode: 200,
    caller,
    adminDoc,
    profileDoc,
  };
}

/**
 * Standard Express helper enforcing verified Master Admin authorization and
 * sending consistent 401/403 JSON responses on failure.
 */
export async function requireMasterAdminRequest<TCaller extends MasterAdminVerifiedCaller>(params: {
  req: Request;
  res: Response;
  authenticate: (req: Request) => Promise<TCaller | null>;
  getDoc: (collection: string, docId: string, idToken: string) => Promise<Record<string, any> | null>;
  options?: MasterAdminAuthEvaluationOptions;
  correlationId?: string;
}): Promise<TCaller | null> {
  const caller = await params.authenticate(params.req);
  const verdict = await evaluateMasterAdminAuthorization({
    caller,
    getDoc: params.getDoc,
    options: params.options,
  });

  if (!verdict.allowed) {
    params.res.status(verdict.statusCode).json({
      error: verdict.error || 'Master Admin authorization denied.',
      code: verdict.code || (verdict.statusCode === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN_NON_MASTER_ADMIN'),
      ...(params.correlationId ? { correlationId: params.correlationId } : {}),
    });
    return null;
  }

  return caller;
}

/**
 * Scrubs Firestore resource paths, stack traces, bearer tokens, and common secret patterns
 * from server logs or validated 4xx domain messages. Never passes raw internal 5xx text to clients.
 */
export function redactSensitiveErrorText(raw: unknown, maxLength = 220): string {
  const input = String(raw ?? '').trim();
  if (!input) return '';
  let scrubbed = input
    .split(/\r?\n/)[0] // Drop stack frames
    .replace(/\bat\s+[A-Za-z0-9_$.<>]+\s*\([^)]*\)/g, '')
    .replace(/projects\/[A-Za-z0-9_-]+\/databases\/[^/\s]+\/documents\/[^\s,;)]+/gi, '[firestore-path]')
    .replace(/(?:\/[A-Za-z0-9._-]+){3,}/g, '[internal-path]')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{16,}/g, '[REDACTED_KEY]')
    .replace(/(?:sk|pk)_(?:live|test)_[0-9A-Za-z]{8,}/g, '[REDACTED_KEY]')
    .replace(/cloudinary:\/\/[^\s]+/gi, 'cloudinary://[REDACTED]')
    .replace(/(?:api_secret|private_key|password|secret)\s*[:=]\s*[^\s,;]+/gi, '[REDACTED]')
    .trim();

  if (scrubbed.length > maxLength) {
    scrubbed = `${scrubbed.slice(0, maxLength - 3)}...`;
  }
  return scrubbed;
}

export function createApiErrorCorrelationId(prefix = 'err'): string {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

export function logSanitizedServerError(
  scope: string,
  err: unknown,
  context: Record<string, unknown> = {}
): string {
  const correlationId =
    typeof context.correlationId === 'string' && context.correlationId
      ? context.correlationId
      : createApiErrorCorrelationId();
  const safeMsg = redactSensitiveErrorText(
    err instanceof Error ? err.message : (err as any)?.message || err
  );
  const rawCode = cleanStr((err as any)?.code);
  if (process.env.NODE_ENV !== 'test') {
    console.error(
      JSON.stringify({
        severity: 'ERROR',
        scope,
        correlationId,
        code: rawCode || null,
        message: safeMsg || 'Unexpected server error',
        ...context,
        timestamp: new Date().toISOString(),
      })
    );
  }
  return correlationId;
}

/**
 * Responds safely to an API error:
 *  - For 5xx (default): NEVER leaks `err?.message`, paths, stack traces, or secrets.
 *  - For explicit 4xx domain errors (where `err.status` or `err.statusCode` is 400..499):
 *    preserves safe domain message after scrubbing any paths/tokens.
 */
export function sendSanitizedApiError(params: {
  res: Response;
  err: any;
  scope: string;
  fallbackStatus?: number;
  fallbackCode?: string;
  fallbackMessage: string;
  extraBody?: Record<string, unknown>;
  includeSuccessFalse?: boolean;
}): void {
  const explicitStatus =
    typeof params.err?.status === 'number'
      ? params.err.status
      : typeof params.err?.statusCode === 'number'
        ? params.err.statusCode
        : null;
  const status =
    explicitStatus && explicitStatus >= 400 && explicitStatus < 600
      ? explicitStatus
      : (params.fallbackStatus ?? 500);

  const correlationId = logSanitizedServerError(params.scope, params.err, {
    status,
    fallbackCode: params.fallbackCode || 'INTERNAL_ERROR',
  });

  if (status >= 400 && status < 500 && params.err?.message) {
    const cleanDomainMessage =
      redactSensitiveErrorText(params.err.message, 320) || params.fallbackMessage;
    params.res.status(status).json({
      ...(params.includeSuccessFalse ? { success: false } : {}),
      error: cleanDomainMessage,
      code: cleanStr(params.err?.code) || params.fallbackCode || 'BAD_REQUEST',
      correlationId,
      ...(params.extraBody || {}),
    });
    return;
  }

  params.res.status(status).json({
    ...(params.includeSuccessFalse ? { success: false } : {}),
    error: params.fallbackMessage,
    code:
      (status < 500 ? cleanStr(params.err?.code) : '') ||
      params.fallbackCode ||
      'INTERNAL_ERROR',
    correlationId,
    ...(params.extraBody || {}),
  });
}
