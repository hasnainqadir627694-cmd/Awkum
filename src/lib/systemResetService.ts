import { apiFetch as fetch } from './apiFetch';
import {
  EmailAuthProvider,
  GoogleAuthProvider,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
} from 'firebase/auth';
import { auth } from './firebase';
import {
  PROTECTED_DATA_CATEGORIES,
  ProtectedCategorySummary,
  REAUTH_MAX_AGE_SECONDS,
  RESETTABLE_SCOPES,
  RESET_CONFIRMATION_PHRASE,
  RESET_OPERATION_TTL_SECONDS,
  ResettableScopeId,
} from './systemResetPolicy';

export {
  PROTECTED_DATA_CATEGORIES,
  REAUTH_MAX_AGE_SECONDS,
  RESETTABLE_SCOPES,
  RESET_CONFIRMATION_PHRASE,
  RESET_OPERATION_TTL_SECONDS,
};
export type { ProtectedCategorySummary, ResettableScopeId };

export interface ResettableScopeInspection {
  id: ResettableScopeId;
  label: string;
  description: string;
  recomputableFromSource: boolean;
  collections: Array<{ collection: string; count: number }>;
  totalDocuments: number;
}

export interface SystemResetInspectionResponse {
  authorized: boolean;
  adminUid: string;
  adminEmail: string;
  signInProvider: string;
  authTime: number | null;
  reauthWindowSeconds: number;
  operationTtlSeconds: number;
  requiredConfirmationPhrase: string;
  resettableScopes: ResettableScopeInspection[];
  protectedCategories: ProtectedCategorySummary[];
}

export interface SystemResetAuthorizationResponse {
  operationId: string;
  challengeNonce: string;
  expiresAt: string;
  reauthVerifiedAt: string;
  selectedScopes: ResettableScopeId[];
  targetCollections: string[];
}

export interface PreResetBackupResponse {
  backupId: string;
  backupTimestamp: string;
  documentCount: number;
  checksumSha256: string;
  backupPayload: Record<string, any>;
}

export interface SystemResetExecutionResult {
  success: boolean;
  operationId: string;
  status: string;
  backupId: string | null;
  backupChecksum: string | null;
  startedAt: string | null;
  completedAt: string | null;
  deletedCount: number;
  scopesAffected: ResettableScopeId[];
  collectionsCleared: string[];
  preservedCategories: string[];
}

export interface SystemResetOperationStatus {
  operationId: string;
  adminUid: string;
  adminEmail: string;
  selectedScopes: ResettableScopeId[];
  targetCollections: string[];
  reauthVerifiedAt: string;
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

export class SystemResetApiError extends Error {
  status: number;
  code: string;
  details?: Record<string, any>;

  constructor(message: string, status: number, code: string, details?: Record<string, any>) {
    super(message);
    this.name = 'SystemResetApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function getFreshIdToken(forceRefresh = false): Promise<string> {
  const currentUser = auth?.currentUser;
  if (!currentUser) {
    throw new SystemResetApiError(
      'Active Firebase Authentication session not found. Please sign in again.',
      401,
      'UNAUTHENTICATED'
    );
  }
  return currentUser.getIdToken(forceRefresh);
}

async function apiFetchJson<T>(
  path: string,
  options: RequestInit = {},
  forceTokenRefresh = false
): Promise<T> {
  const token = await getFreshIdToken(forceTokenRefresh);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);

  try {
    const res = await fetch(`/api/admin/system-reset${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      },
      signal: controller.signal,
    });

    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new SystemResetApiError(
        data?.error || `Request failed with status ${res.status}.`,
        res.status,
        data?.code || 'API_ERROR',
        data
      );
    }

    return data as T;
  } catch (err: any) {
    if (err instanceof SystemResetApiError) throw err;
    if (err?.name === 'AbortError') {
      throw new SystemResetApiError(
        'Server request timed out while communicating with Danger Zone backend.',
        504,
        'REQUEST_TIMEOUT'
      );
    }
    throw new SystemResetApiError(
      err?.message || 'Unable to reach Danger Zone backend service.',
      502,
      'NETWORK_ERROR'
    );
  } finally {
    clearTimeout(timer);
  }
}

export function getAdminReauthCapabilities(): {
  authenticated: boolean;
  email: string | null;
  providerIds: string[];
  supportsPassword: boolean;
  supportsGoogle: boolean;
} {
  const user = auth?.currentUser || null;
  if (!user) {
    return {
      authenticated: false,
      email: null,
      providerIds: [],
      supportsPassword: false,
      supportsGoogle: false,
    };
  }
  const providerIds = Array.isArray(user.providerData)
    ? user.providerData.map((p) => p?.providerId).filter((id): id is string => Boolean(id))
    : [];
  return {
    authenticated: true,
    email: user.email || null,
    providerIds,
    supportsPassword: providerIds.includes('password'),
    supportsGoogle: providerIds.includes('google.com'),
  };
}

/**
 * Gate 1: Inspect live counts & verify Master Admin backend authorization.
 */
export async function inspectSystemReset(): Promise<SystemResetInspectionResponse> {
  return apiFetchJson<SystemResetInspectionResponse>('/inspect', { method: 'GET' });
}

/**
 * Gate 2 (Password): Re-authenticate directly with Firebase Auth using current password.
 * Never compares passwords against Firestore and never persists/forwards the password.
 */
export async function reauthenticateMasterAdminWithPassword(
  currentPassword: string
): Promise<{ verifiedAt: string; idToken: string }> {
  const user = auth?.currentUser;
  if (!user || !user.email) {
    throw new SystemResetApiError(
      'Your authentication session has expired. Please sign out and log back in as Master Admin.',
      401,
      'SESSION_EXPIRED'
    );
  }
  if (!currentPassword) {
    throw new SystemResetApiError(
      'Please enter your current Master Admin password.',
      400,
      'PASSWORD_REQUIRED'
    );
  }

  try {
    const credential = EmailAuthProvider.credential(user.email, currentPassword);
    await reauthenticateWithCredential(user, credential);
    const idToken = await user.getIdToken(true);
    return {
      verifiedAt: new Date().toISOString(),
      idToken,
    };
  } catch (err: any) {
    const code = String(err?.code || '');
    if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
      throw new SystemResetApiError(
        'Incorrect password. Re-authentication failed.',
        401,
        'WRONG_PASSWORD'
      );
    }
    if (code === 'auth/too-many-requests') {
      throw new SystemResetApiError(
        'Too many failed password attempts. Please wait briefly before retrying.',
        429,
        'RATE_LIMITED'
      );
    }
    if (code === 'auth/user-token-expired' || code === 'auth/requires-recent-login') {
      throw new SystemResetApiError(
        'Your authentication session has expired. Please sign in again.',
        401,
        'SESSION_EXPIRED'
      );
    }
    if (code === 'auth/operation-not-allowed' || code === 'auth/invalid-login-credentials') {
      throw new SystemResetApiError(
        'Password verification failed or password authentication is not enabled for this account.',
        401,
        'REAUTH_FAILED'
      );
    }
    throw new SystemResetApiError(
      err?.message || 'Unable to verify credentials with Firebase Authentication.',
      401,
      code || 'REAUTH_FAILED'
    );
  }
}

/**
 * Gate 2 (Federated Google Provider fallback when account has no password provider linked):
 * Re-authenticate via Google Auth popup using Firebase Authentication directly.
 */
export async function reauthenticateMasterAdminWithGoogle(): Promise<{
  verifiedAt: string;
  idToken: string;
}> {
  const user = auth?.currentUser;
  if (!user || !user.email) {
    throw new SystemResetApiError(
      'Your authentication session has expired. Please sign in again.',
      401,
      'SESSION_EXPIRED'
    );
  }

  try {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({
      login_hint: user.email,
      prompt: 'select_account',
    });
    await reauthenticateWithPopup(user, provider);
    const idToken = await user.getIdToken(true);
    return {
      verifiedAt: new Date().toISOString(),
      idToken,
    };
  } catch (err: any) {
    const code = String(err?.code || '');
    if (code === 'auth/popup-closed-by-user') {
      throw new SystemResetApiError(
        'Provider re-authentication popup was closed before completion.',
        401,
        'POPUP_CLOSED'
      );
    }
    if (code === 'auth/popup-blocked') {
      throw new SystemResetApiError(
        'Browser blocked the Google re-authentication popup. Please allow popups and retry.',
        400,
        'POPUP_BLOCKED'
      );
    }
    if (code === 'auth/user-mismatch') {
      throw new SystemResetApiError(
        `You must re-authenticate using the exact signed-in Master Admin account (${user.email}).`,
        403,
        'USER_MISMATCH'
      );
    }
    throw new SystemResetApiError(
      err?.message || 'Google provider re-authentication failed.',
      401,
      code || 'REAUTH_FAILED'
    );
  }
}

/**
 * Gate 2 -> Backend Challenge Creation: verifies recent auth_time and locks target scopes.
 */
export async function authorizeSystemReset(
  selectedScopes: ResettableScopeId[]
): Promise<SystemResetAuthorizationResponse> {
  return apiFetchJson<SystemResetAuthorizationResponse>(
    '/authorize',
    {
      method: 'POST',
      body: JSON.stringify({ selectedScopes }),
    },
    true
  );
}

/**
 * Gate 3 Step 1 -> Mandatory Pre-Reset Server Backup & Read-Back Checksum Verification.
 */
export async function createAndVerifyPreResetBackup(
  operationId: string,
  challengeNonce: string
): Promise<PreResetBackupResponse> {
  return apiFetchJson<PreResetBackupResponse>(
    '/backup',
    {
      method: 'POST',
      body: JSON.stringify({ operationId, challengeNonce }),
    },
    false
  );
}

/**
 * Gate 4 -> Execute Verified Scoped System Reset on Protected Backend Endpoint.
 */
export async function executeProtectedSystemReset(params: {
  operationId: string;
  challengeNonce: string;
  backupId: string;
  confirmationPhrase: string;
}): Promise<SystemResetExecutionResult> {
  return apiFetchJson<SystemResetExecutionResult>(
    '/execute',
    {
      method: 'POST',
      body: JSON.stringify(params),
    },
    false
  );
}

/**
 * Inspect Operation Status (for partial-failure / interrupted reset inspection).
 */
export async function getSystemResetOperationStatus(
  operationId: string
): Promise<SystemResetOperationStatus> {
  return apiFetchJson<SystemResetOperationStatus>(
    `/status/${encodeURIComponent(operationId)}`,
    { method: 'GET' },
    false
  );
}

/**
 * Explicitly cancel an active pending reset operation prior to execution.
 */
export async function cancelSystemResetOperation(operationId: string): Promise<void> {
  await apiFetchJson('/cancel', {
    method: 'POST',
    body: JSON.stringify({ operationId }),
  });
}

/**
 * Downloads verified pre-reset backup payload as local JSON file for archival.
 */
export function downloadBackupJsonFile(backupData: Record<string, any>): void {
  const jsonStr = JSON.stringify(backupData, null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `awkum-classhub-pre-reset-backup-${new Date().toISOString().split('T')[0]}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
