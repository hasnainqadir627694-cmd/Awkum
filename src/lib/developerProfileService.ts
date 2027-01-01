import { apiFetch as fetch } from './apiFetch';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { auth, db } from './firebase';
import { recordAuditLog } from './authService';
import { getCachedOrFetch, invalidateSharedCache } from './firestoreSharedCache';
import { isSnapshotFromCache, recordOneShotRead } from './clientFirestoreMetrics';
import {
  DEVELOPER_PROFILE_COLLECTION,
  DEVELOPER_PROFILE_DOC_ID,
  DeveloperProfileData,
  DeveloperTeamMemberSource,
  INITIAL_DEVELOPER_PROFILE,
  PublicDeveloperTeamMember,
  TeamMemberInputPayload,
  cloneDeveloperProfile,
  parseDeveloperProfileDocument,
  parsePrivateTeamMemberDoc,
  validateAndSanitizeDeveloperProfile,
} from './developerProfilePolicy';

export type DeveloperProfileViewMode = 'public' | 'admin';

export type DeveloperProfileFetchStatus =
  | 'loaded'
  | 'fallback_default'
  | 'unpublished'
  | 'error';

export interface DeveloperProfileFetchResult {
  status: DeveloperProfileFetchStatus;
  profile: DeveloperProfileData | null;
  existsInFirestore: boolean;
  isFallback: boolean;
  error?: string;
  errorCode?: string;
}

export interface DeveloperProfileSaveStatus {
  canPersist: boolean;
  firestoreMode: 'admin_sdk' | 'rest_fallback';
  projectId: string;
  uid: string;
  email: string;
  emailVerified: boolean;
  adminRecordPresent: boolean;
  userProfileRoleConflict: boolean;
  userProfileRole: string | null;
  blockingCode: string | null;
  blockingReason: string | null;
}

export interface DeveloperProfileSnapshotAdapter {
  exists: () => boolean;
  data: () => Record<string, unknown> | undefined;
  metadata?: { fromCache?: boolean };
}

export interface DeveloperProfileServiceDeps {
  getDocFn?: () => Promise<DeveloperProfileSnapshotAdapter>;
  setDocFn?: (payload: DeveloperProfileData) => Promise<void>;
  getIdTokenFn?: () => Promise<string>;
  recordAuditLogFn?: (entry: {
    action: string;
    performedBy: string;
    details: string;
    category: 'branding' | 'security' | 'user' | 'role' | 'academic';
    status: 'success' | 'warning' | 'error';
  }) => Promise<unknown>;
  cacheTtlMs?: number;
}

const CACHE_KEY_PREFIX = 'appConfig:developerProfile:';
const PUBLIC_DEVELOPER_PROFILE_STORAGE_KEY = 'awkum_public_developer_profile_v1';
const PUBLIC_PROFILE_STORAGE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes short-lived cache

export function getDeveloperProfileCacheKey(mode: DeveloperProfileViewMode): string {
  return `${CACHE_KEY_PREFIX}${mode}`;
}

export function readCachedPublicDeveloperProfile(nowMs: number = Date.now()): DeveloperProfileData | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PUBLIC_DEVELOPER_PROFILE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.profile) {
      window.localStorage.removeItem(PUBLIC_DEVELOPER_PROFILE_STORAGE_KEY);
      return null;
    }
    const savedAt = Number(parsed.savedAt || 0);
    if (!Number.isFinite(savedAt) || savedAt <= 0 || nowMs - savedAt > PUBLIC_PROFILE_STORAGE_TTL_MS) {
      window.localStorage.removeItem(PUBLIC_DEVELOPER_PROFILE_STORAGE_KEY);
      return null;
    }
    const profile = parseDeveloperProfileDocument(parsed.profile as Record<string, unknown>);
    if (!profile.published) {
      window.localStorage.removeItem(PUBLIC_DEVELOPER_PROFILE_STORAGE_KEY);
      return null;
    }
    return profile;
  } catch {
    try {
      window.localStorage.removeItem(PUBLIC_DEVELOPER_PROFILE_STORAGE_KEY);
    } catch {}
    return null;
  }
}

export function writeCachedPublicDeveloperProfile(
  profile: DeveloperProfileData,
  nowMs: number = Date.now()
): void {
  if (typeof window === 'undefined' || !profile.published) return;
  try {
    window.localStorage.setItem(
      PUBLIC_DEVELOPER_PROFILE_STORAGE_KEY,
      JSON.stringify({
        savedAt: nowMs,
        profile,
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function clearCachedPublicDeveloperProfile(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(PUBLIC_DEVELOPER_PROFILE_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function invalidateDeveloperProfileCache(): void {
  invalidateSharedCache(getDeveloperProfileCacheKey('public'));
  invalidateSharedCache(getDeveloperProfileCacheKey('admin'));
}

function extractFirestoreErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return 'unknown';
  const e = err as { code?: unknown; message?: unknown };
  if (typeof e.code === 'string' && e.code) return e.code.toLowerCase();
  const msg = typeof e.message === 'string' ? e.message.toLowerCase() : '';
  if (msg.includes('permission-denied') || msg.includes('missing or insufficient permissions')) {
    return 'permission-denied';
  }
  if (msg.includes('resource-exhausted') || msg.includes('quota')) {
    return 'resource-exhausted';
  }
  return 'unknown';
}

/**
 * Fetches appConfig/developerProfile text and links on demand using shared in-flight
 * deduplication and short-lived TTL caching. Never attaches real-time listeners or polling.
 */
export async function fetchDeveloperProfile(
  options: {
    mode?: DeveloperProfileViewMode;
    forceRefresh?: boolean;
    deps?: DeveloperProfileServiceDeps;
  } = {}
): Promise<DeveloperProfileFetchResult> {
  const mode: DeveloperProfileViewMode = options.mode === 'admin' ? 'admin' : 'public';
  const cacheKey = getDeveloperProfileCacheKey(mode);
  const ttlMs = options.deps?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;

  if (options.forceRefresh) {
    invalidateSharedCache(cacheKey);
  }

  return getCachedOrFetch<DeveloperProfileFetchResult>(
    cacheKey,
    async () => {
      try {
        let snap: DeveloperProfileSnapshotAdapter;

        if (options.deps?.getDocFn) {
          snap = await options.deps.getDocFn();
        } else {
          if (!db) {
            return {
              status: 'fallback_default',
              profile: cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE),
              existsInFirestore: false,
              isFallback: true,
            };
          }
          const ref = doc(db, DEVELOPER_PROFILE_COLLECTION, DEVELOPER_PROFILE_DOC_ID);
          snap = (await getDoc(ref)) as unknown as DeveloperProfileSnapshotAdapter;
          recordOneShotRead({
            collection: DEVELOPER_PROFILE_COLLECTION,
            label: `developer_profile_${mode}`,
            source: 'developerProfileService.fetchDeveloperProfile',
            operation: 'getDoc',
            docCount: 1,
            fromCache: isSnapshotFromCache(snap),
          });
        }

        if (!snap.exists()) {
          return {
            status: 'fallback_default',
            profile: cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE),
            existsInFirestore: false,
            isFallback: true,
          };
        }

        const rawData = snap.data() || {};
        const parsed = parseDeveloperProfileDocument(rawData);

        if (mode === 'public' && !parsed.published) {
          clearCachedPublicDeveloperProfile();
          return {
            status: 'unpublished',
            profile: null,
            existsInFirestore: true,
            isFallback: false,
          };
        }

        if (mode === 'public' && parsed.published && !options.deps?.getDocFn) {
          writeCachedPublicDeveloperProfile(parsed);
        }

        return {
          status: 'loaded',
          profile: parsed,
          existsInFirestore: true,
          isFallback: false,
        };
      } catch (err) {
        const errorCode = extractFirestoreErrorCode(err);
        if (mode === 'public' && errorCode === 'permission-denied') {
          clearCachedPublicDeveloperProfile();
          return {
            status: 'unpublished',
            profile: null,
            existsInFirestore: true,
            isFallback: false,
            errorCode,
          };
        }

        if (mode === 'public' && !options.deps?.getDocFn) {
          const cachedOffline = readCachedPublicDeveloperProfile();
          if (cachedOffline) {
            return {
              status: 'loaded',
              profile: cachedOffline,
              existsInFirestore: true,
              isFallback: false,
            };
          }
        }

        const message =
          err instanceof Error && err.message
            ? err.message
            : 'Unable to load developer profile right now.';
        return {
          status: 'error',
          profile: null,
          existsInFirestore: false,
          isFallback: false,
          error: message,
          errorCode,
        };
      }
    },
    ttlMs
  );
}

/**
 * Queries the authenticated Master Admin readiness endpoint to verify whether Firestore
 * writes to appConfig/developerProfile can succeed in the active runtime environment.
 */
export async function fetchDeveloperProfileSaveStatus(
  options: { getIdTokenFn?: () => Promise<string> } = {}
): Promise<DeveloperProfileSaveStatus | null> {
  if (typeof fetch !== 'function') return null;

  let idToken = '';
  if (options.getIdTokenFn) {
    idToken = await options.getIdTokenFn();
  } else if (auth?.currentUser) {
    idToken = await auth.currentUser.getIdToken();
  }
  if (!idToken) return null;

  const callStatus = async (token: string) =>
    fetch('/api/admin/developer-profile/status', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });

  let response = await callStatus(idToken).catch(() => null);
  if (!response) return null;
  if ((response.status === 401 || response.status === 403) && !options.getIdTokenFn && auth?.currentUser) {
    const freshToken = await auth.currentUser.getIdToken(true).catch(() => '');
    if (freshToken && freshToken !== idToken) {
      const prevResponse = response;
      response = await callStatus(freshToken).catch(() => prevResponse);
    }
  }
  if (!response.ok) return null;
  const data = (await response.json().catch(() => null)) as DeveloperProfileSaveStatus | null;
  return data && typeof data === 'object' ? data : null;
}

/**
 * Persists the validated Developer Profile document to appConfig/developerProfile
 * via the authenticated Master Admin server endpoint (falling back to client Firestore
 * only in injected test harnesses or if the route is unavailable), invalidates shared
 * caches, and records an audit log entry.
 */
export async function saveDeveloperProfile(
  draft: DeveloperProfileData,
  adminEmail: string,
  options: {
    deps?: DeveloperProfileServiceDeps;
  } = {}
): Promise<DeveloperProfileData> {
  const { valid, errors, sanitized } = validateAndSanitizeDeveloperProfile(draft, adminEmail);
  if (!valid) {
    throw new Error(errors[0] || 'Please fix the validation errors before saving.');
  }

  let committedProfile = sanitized;
  let cachedIdToken = '';

  const resolveIdToken = async (forceRefresh = false): Promise<string> => {
    if (cachedIdToken && !forceRefresh) return cachedIdToken;
    cachedIdToken = options.deps?.getIdTokenFn
      ? await options.deps.getIdTokenFn()
      : auth?.currentUser
      ? await auth.currentUser.getIdToken(forceRefresh)
      : '';
    return cachedIdToken;
  };

  if (options.deps?.setDocFn) {
    await options.deps.setDocFn(sanitized);
  } else {
    let idToken = await resolveIdToken(false);
    if (!idToken) {
      throw new Error('You must be signed in as Master Admin to save the developer profile.');
    }

    let persistedViaServer = false;
    if (typeof fetch === 'function') {
      const postProfile = async (token: string) =>
        fetch('/api/admin/developer-profile', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ profile: sanitized }),
        });

      let response = await postProfile(idToken);

      if (response.status !== 404) {
        let rawText = await response.text().catch(() => '');
        let parsed: Record<string, unknown> = {};
        try {
          parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
        } catch {
          parsed = {};
        }

        // If session token was stale (e.g. just verified email), force-refresh token once and retry
        if (
          !response.ok &&
          (response.status === 401 ||
            (response.status === 403 && parsed.code === 'EMAIL_NOT_VERIFIED')) &&
          !options.deps?.getIdTokenFn &&
          auth?.currentUser
        ) {
          const freshToken = await resolveIdToken(true).catch(() => '');
          if (freshToken && freshToken !== idToken) {
            idToken = freshToken;
            response = await postProfile(idToken);
            rawText = await response.text().catch(() => '');
            try {
              parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
            } catch {
              parsed = {};
            }
          }
        }

        if (!response.ok) {
          const msg =
            typeof parsed.error === 'string' && parsed.error
              ? parsed.error
              : `Unable to save Developer Profile (HTTP ${response.status}).`;
          throw Object.assign(new Error(msg), {
            code: typeof parsed.code === 'string' ? parsed.code : undefined,
            status: response.status,
          });
        }

        if (parsed.profile && typeof parsed.profile === 'object') {
          committedProfile = parseDeveloperProfileDocument(
            parsed.profile as Record<string, unknown>
          );
        }
        persistedViaServer = true;
      }
    }

    if (!persistedViaServer) {
      if (!db) {
        throw new Error('Firestore is not initialized.');
      }
      const ref = doc(db, DEVELOPER_PROFILE_COLLECTION, DEVELOPER_PROFILE_DOC_ID);
      await setDoc(ref, sanitized);
    }
  }

  invalidateDeveloperProfileCache();
  if (committedProfile.published) {
    writeCachedPublicDeveloperProfile(committedProfile);
  } else {
    clearCachedPublicDeveloperProfile();
  }

  const auditFn = options.deps?.recordAuditLogFn || recordAuditLog;
  await auditFn({
    action: committedProfile.published
      ? 'Developer Profile Published'
      : 'Developer Profile Saved as Draft',
    performedBy: adminEmail,
    details: `Updated About Developer profile (${committedProfile.fullName}) · visibility: ${
      committedProfile.published ? 'published' : 'unpublished'
    }`,
    category: 'branding',
    status: 'success',
  }).catch(() => {});

  return committedProfile;
}

export interface AdminTeamServiceDeps {
  getIdTokenFn?: () => Promise<string>;
  fetchFn?: typeof fetch;
}

export interface AdminTeamMutationResult {
  member: DeveloperTeamMemberSource;
  publicProjection: PublicDeveloperTeamMember[];
}

export interface AdminTeamReorderResult {
  members: DeveloperTeamMemberSource[];
  publicProjection: PublicDeveloperTeamMember[];
}

async function callMasterAdminTeamEndpoint<T>(
  url: string,
  options: {
    method: 'GET' | 'POST' | 'PATCH';
    body?: Record<string, unknown>;
    deps?: AdminTeamServiceDeps;
    fallbackError: string;
  }
): Promise<T> {
  const fetchImpl = options.deps?.fetchFn || fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Network fetch is unavailable in this environment.');
  }

  const getToken = async (forceRefresh = false): Promise<string> => {
    if (options.deps?.getIdTokenFn) return options.deps.getIdTokenFn();
    if (!auth?.currentUser) return '';
    return auth.currentUser.getIdToken(forceRefresh);
  };

  let idToken = await getToken(false);
  if (!idToken) {
    throw new Error('Master Admin sign-in is required to manage team members.');
  }

  const execute = async (token: string) =>
    fetchImpl(url, {
      method: options.method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });

  let response = await execute(idToken);
  let rawText = await response.text().catch(() => '');
  let parsed: Record<string, any> = {};
  try {
    parsed = rawText ? (JSON.parse(rawText) as Record<string, any>) : {};
  } catch {
    parsed = {};
  }

  if (
    !response.ok &&
    (response.status === 401 ||
      (response.status === 403 && parsed.code === 'EMAIL_NOT_VERIFIED')) &&
    !options.deps?.getIdTokenFn &&
    auth?.currentUser
  ) {
    const freshToken = await getToken(true).catch(() => '');
    if (freshToken && freshToken !== idToken) {
      idToken = freshToken;
      response = await execute(idToken);
      rawText = await response.text().catch(() => '');
      try {
        parsed = rawText ? (JSON.parse(rawText) as Record<string, any>) : {};
      } catch {
        parsed = {};
      }
    }
  }

  if (!response.ok) {
    const msg =
      typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : `${options.fallbackError} (HTTP ${response.status}).`;
    throw Object.assign(new Error(msg), {
      code: typeof parsed.code === 'string' ? parsed.code : undefined,
      status: response.status,
    });
  }

  return parsed as T;
}

export async function fetchAdminTeamMembers(
  deps?: AdminTeamServiceDeps
): Promise<DeveloperTeamMemberSource[]> {
  const res = await callMasterAdminTeamEndpoint<{ members?: unknown[] }>(
    '/api/admin/developer-team',
    {
      method: 'GET',
      deps,
      fallbackError: 'Unable to load team members',
    }
  );
  const rawList = Array.isArray(res.members) ? res.members : [];
  return rawList
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const obj = row as Record<string, unknown>;
      return parsePrivateTeamMemberDoc(String(obj.id || ''), obj);
    })
    .filter((m): m is DeveloperTeamMemberSource => Boolean(m));
}

export async function createAdminTeamMember(
  payload: TeamMemberInputPayload,
  deps?: AdminTeamServiceDeps
): Promise<AdminTeamMutationResult> {
  const res = await callMasterAdminTeamEndpoint<AdminTeamMutationResult>(
    '/api/admin/developer-team',
    {
      method: 'POST',
      body: { member: payload },
      deps,
      fallbackError: 'Unable to create team member',
    }
  );
  invalidateDeveloperProfileCache();
  return res;
}

export async function updateAdminTeamMember(
  memberId: string,
  payload: TeamMemberInputPayload,
  deps?: AdminTeamServiceDeps
): Promise<AdminTeamMutationResult> {
  const res = await callMasterAdminTeamEndpoint<AdminTeamMutationResult>(
    `/api/admin/developer-team/${encodeURIComponent(memberId)}`,
    {
      method: 'PATCH',
      body: { member: payload },
      deps,
      fallbackError: 'Unable to update team member',
    }
  );
  invalidateDeveloperProfileCache();
  return res;
}

export async function reorderAdminTeamMembers(
  orderedIds: string[],
  deps?: AdminTeamServiceDeps
): Promise<AdminTeamReorderResult> {
  const res = await callMasterAdminTeamEndpoint<AdminTeamReorderResult>(
    '/api/admin/developer-team/reorder',
    {
      method: 'POST',
      body: { orderedIds },
      deps,
      fallbackError: 'Unable to reorder team members',
    }
  );
  invalidateDeveloperProfileCache();
  return res;
}

export async function archiveAdminTeamMember(
  memberId: string,
  deps?: AdminTeamServiceDeps
): Promise<AdminTeamMutationResult> {
  const res = await callMasterAdminTeamEndpoint<AdminTeamMutationResult>(
    `/api/admin/developer-team/${encodeURIComponent(memberId)}/archive`,
    {
      method: 'POST',
      body: {},
      deps,
      fallbackError: 'Unable to archive team member',
    }
  );
  invalidateDeveloperProfileCache();
  return res;
}

