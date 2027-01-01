import { apiFetch as fetch } from './apiFetch';
/**
 * PWA Device Notification & Web Push Manager for AWKUM ClassHub
 *
 * Manages:
 * - User-configurable notification category preferences:
 *   Class Cancellations, Assignments, Published Marks, Schedule Reminders, and Attendance
 * - Browser Notification permission requests (only triggered by explicit user click)
 * - Web Push VAPID subscription lifecycle synced with `/api/push/*` & Firestore
 * - Foreground / real-time Service Worker OS notifications deduplicated by eventId
 */

import { doc, getDoc, setDoc } from 'firebase/firestore';
import { auth, db } from './firebase';
import type {
  BroadcastGenderTarget,
  PwaNotificationPreferences,
  StudentGender,
} from '../data/adminData';

export type PwaNotificationCategory =
  | 'cancellations'
  | 'assignments'
  | 'marks'
  | 'scheduleReminders'
  | 'attendance';

export type PushSubscriptionStatus =
  | 'unsupported'
  | 'permission_default'
  | 'permission_denied'
  | 'granted_no_subscription'
  | 'active_synced'
  | 'offline_paused'
  | 'sync_failed';

export const PUSH_SUBSCRIPTION_STATUS_LABELS: Record<PushSubscriptionStatus, string> = {
  unsupported: 'Unsupported browser',
  permission_default: 'Permission not requested',
  permission_denied: 'Permission denied',
  granted_no_subscription: 'Permission granted but no subscription',
  active_synced: 'Subscription active and synchronized',
  offline_paused: 'Paused while offline',
  sync_failed: 'Subscription synchronization failed',
};

export type PushSyncErrorCode =
  | 'PUSH_UNSUPPORTED'
  | 'PERMISSION_DENIED'
  | 'PERMISSION_NOT_GRANTED'
  | 'SERVICE_WORKER_REGISTRATION_FAILED'
  | 'SERVICE_WORKER_NOT_READY'
  | 'VAPID_KEY_FETCH_FAILED'
  | 'VAPID_KEY_INVALID'
  | 'PUSH_SUBSCRIBE_FAILED'
  | 'FIREBASE_AUTH_MISSING'
  | 'FIREBASE_TOKEN_FAILED'
  | 'SUBSCRIPTION_SAVE_FAILED'
  | 'SUBSCRIPTION_STATUS_FAILED'
  | 'SUBSCRIPTION_NOT_FOUND';

export interface PushSubscriptionDiagnostics {
  status: PushSubscriptionStatus;
  statusLabel: string;
  supported: boolean;
  permission: NotificationPermission | 'unsupported';
  swReady: boolean;
  hasBrowserSubscription: boolean;
  serverSynced: boolean;
  vapidConfigured: boolean | null;
  activeDeviceCount: number;
  error?: string;
  errorCode?: PushSyncErrorCode;
  serverErrorCode?: string;
  correlationId?: string;
  failureStage?: string;
  httpStatus?: number;
  retryAfterSeconds?: number;
}

export type SelfTestPushStatus =
  | 'accepted_by_push_service'
  | 'no_subscription'
  | 'permission_not_granted'
  | 'delivery_failed';

export interface SelfTestPushResult {
  success: boolean;
  status: SelfTestPushStatus;
  targetScope: 'current_device' | 'all_user_devices';
  subscriptionExists: boolean;
  matchedDeviceCount: number;
  vapidConfigured: boolean;
  pushAttempted: boolean;
  pushAcceptedByService: number;
  pushFailed: number;
  pushRemoved: number;
  failureReason: string | null;
  deliveryNote: string;
}

export const DEFAULT_PWA_NOTIFICATION_PREFS: PwaNotificationPreferences = {
  enabled: false,
  cancellations: true,
  assignments: true,
  marks: true,
  scheduleReminders: true,
  attendance: true,
};

const PREFS_STORAGE_PREFIX = 'awkum_pwa_notif_prefs_v1_';
const NOTIFIED_EVENTS_KEY = 'awkum_pwa_notified_event_ids_v1';
const MAX_STORED_EVENT_IDS = 200;

export function getPushSubscriptionStatusLabel(status: PushSubscriptionStatus): string {
  return PUSH_SUBSCRIPTION_STATUS_LABELS[status];
}

export function canTriggerSelfTestPush(
  diagnostics: PushSubscriptionDiagnostics,
  prefs: Pick<PwaNotificationPreferences, 'enabled'>
): boolean {
  return Boolean(
    diagnostics.supported &&
      diagnostics.permission === 'granted' &&
      diagnostics.swReady &&
      diagnostics.hasBrowserSubscription &&
      diagnostics.serverSynced &&
      diagnostics.status === 'active_synced' &&
      prefs.enabled
  );
}

export function normalizePwaNotificationPreferences(
  raw?: Partial<PwaNotificationPreferences> | null
): PwaNotificationPreferences {
  return {
    enabled: Boolean(raw?.enabled),
    cancellations: raw?.cancellations !== undefined ? Boolean(raw.cancellations) : true,
    assignments: raw?.assignments !== undefined ? Boolean(raw.assignments) : true,
    marks: raw?.marks !== undefined ? Boolean(raw.marks) : true,
    scheduleReminders: raw?.scheduleReminders !== undefined ? Boolean(raw.scheduleReminders) : true,
    attendance: raw?.attendance !== undefined ? Boolean(raw.attendance) : true,
  };
}

export function isCategoryEnabledForPwa(
  prefs: PwaNotificationPreferences,
  category: PwaNotificationCategory
): boolean {
  if (!prefs.enabled) return false;
  if (category === 'scheduleReminders') return prefs.scheduleReminders !== false;
  if (category === 'attendance') return prefs.attendance !== false;
  return Boolean(prefs[category]);
}

export function getBrowserNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

export function isPushMessagingSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'Notification' in window &&
    'PushManager' in window
  );
}

export function isPushDeviceOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function readLocalPwaNotificationPrefs(uid?: string): PwaNotificationPreferences {
  if (typeof window === 'undefined') return { ...DEFAULT_PWA_NOTIFICATION_PREFS };
  try {
    const key = `${PREFS_STORAGE_PREFIX}${uid || 'guest'}`;
    const raw = localStorage.getItem(key);
    if (!raw) {
      const permission = getBrowserNotificationPermission();
      return {
        ...DEFAULT_PWA_NOTIFICATION_PREFS,
        enabled: permission === 'granted',
      };
    }
    return normalizePwaNotificationPreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PWA_NOTIFICATION_PREFS };
  }
}

const QUOTA_COOLDOWN_MS = 3 * 60 * 1000;
const PREFS_CACHE_TTL_MS = 5 * 60 * 1000;
const SYNC_SIGNATURE_TTL_MS = 15 * 60 * 1000;
const QUOTA_COOLDOWN_STORAGE_KEY = 'awkum_push_quota_cooldown_v1';
const SYNC_SIGNATURE_STORAGE_KEY = 'awkum_push_synced_sig_v1';

interface QuotaCooldownState {
  untilMs: number;
  httpStatus: number;
  errorCode: PushSyncErrorCode;
  serverErrorCode?: string;
  correlationId?: string;
  retryAfterSeconds?: number;
  error: string;
}

export interface MissedNotificationsReplayResult {
  fetched: number;
  displayed: number;
  skippedSeen: number;
  skippedDisabled: number;
  offline?: boolean;
}

const prefsMemoryCache = new Map<string, { prefs: PwaNotificationPreferences; fetchedAt: number }>();
const inflightPrefsLoads = new Map<string, Promise<PwaNotificationPreferences>>();
const inflightStatusChecks = new Map<string, Promise<PushSubscriptionDiagnostics>>();
const completedSyncSignatures = new Map<string, { sig: string; endpoint: string; syncedAt: number }>();
const inflightReplays = new Map<string, Promise<MissedNotificationsReplayResult>>();
const lastReplayCompletedAt = new Map<string, number>();
const pendingReconnectSyncUids = new Set<string>();
const REPLAY_THROTTLE_MS = 30 * 1000;
const inflightSyncCalls = new Map<
  string,
  Promise<{
    permission: NotificationPermission | 'unsupported';
    pushSubscribed: boolean;
    pushStatus: PushSubscriptionStatus;
    error?: string;
    errorCode?: PushSyncErrorCode;
    httpStatus?: number;
    retryAfterSeconds?: number;
  }>
>();
let quotaCooldownMemory: QuotaCooldownState | null = null;

function isQuotaOrRateLimitHttpStatus(status: number, serverCode?: string): boolean {
  if (status === 429) return true;
  if (status === 503) {
    const cleanCode = String(serverCode || '').trim().toUpperCase();
    return (
      !cleanCode ||
      cleanCode === 'FIRESTORE_QUOTA_EXHAUSTED' ||
      cleanCode === 'FIRESTORE_UNAVAILABLE'
    );
  }
  return false;
}

function parseRetryAfterSeconds(res: Response, errJson: any): number | undefined {
  const jsonSeconds = Number(errJson?.retryAfterSeconds);
  if (Number.isFinite(jsonSeconds) && jsonSeconds > 0) {
    return Math.ceil(jsonSeconds);
  }
  const headerVal = res.headers?.get?.('Retry-After');
  if (!headerVal) return undefined;
  const trimmed = String(headerVal).trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.ceil(numeric);
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const deltaSeconds = Math.ceil((parsedDate - Date.now()) / 1000);
    if (deltaSeconds > 0) return deltaSeconds;
  }
  return undefined;
}

function getActiveQuotaCooldown(): QuotaCooldownState | null {
  const nowMs = Date.now();
  if (quotaCooldownMemory) {
    if (nowMs < quotaCooldownMemory.untilMs) {
      return quotaCooldownMemory;
    }
    quotaCooldownMemory = null;
  }
  if (typeof window !== 'undefined') {
    try {
      const raw = sessionStorage.getItem(QUOTA_COOLDOWN_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as QuotaCooldownState;
        if (parsed && typeof parsed.untilMs === 'number' && nowMs < parsed.untilMs) {
          quotaCooldownMemory = parsed;
          return parsed;
        }
        sessionStorage.removeItem(QUOTA_COOLDOWN_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }
  return null;
}

function recordQuotaExhaustionCooldown(state: Omit<QuotaCooldownState, 'untilMs'>): void {
  const durationMs =
    typeof state.retryAfterSeconds === 'number' && state.retryAfterSeconds > 0
      ? Math.min(Math.max(state.retryAfterSeconds, 5), 15 * 60) * 1000
      : QUOTA_COOLDOWN_MS;
  const entry: QuotaCooldownState = {
    ...state,
    untilMs: Date.now() + durationMs,
  };
  quotaCooldownMemory = entry;
  if (typeof window !== 'undefined') {
    try {
      sessionStorage.setItem(QUOTA_COOLDOWN_STORAGE_KEY, JSON.stringify(entry));
    } catch {
      // ignore storage errors
    }
  }
}

export function clearPushQuotaCooldown(): void {
  quotaCooldownMemory = null;
  if (typeof window !== 'undefined') {
    try {
      sessionStorage.removeItem(QUOTA_COOLDOWN_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

function readCompletedSyncSignature(uid: string): { sig: string; endpoint: string; syncedAt: number } | null {
  const nowMs = Date.now();
  const mem = completedSyncSignatures.get(uid);
  if (mem) {
    if (nowMs - mem.syncedAt < SYNC_SIGNATURE_TTL_MS) {
      return mem;
    }
    completedSyncSignatures.delete(uid);
  }
  if (typeof window !== 'undefined') {
    try {
      const raw = sessionStorage.getItem(`${SYNC_SIGNATURE_STORAGE_KEY}_${uid}`);
      if (raw) {
        const parsed = JSON.parse(raw) as { sig: string; endpoint: string; syncedAt: number };
        if (parsed && typeof parsed.syncedAt === 'number' && nowMs - parsed.syncedAt < SYNC_SIGNATURE_TTL_MS) {
          completedSyncSignatures.set(uid, parsed);
          return parsed;
        }
        sessionStorage.removeItem(`${SYNC_SIGNATURE_STORAGE_KEY}_${uid}`);
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function writeCompletedSyncSignature(uid: string, entry: { sig: string; endpoint: string; syncedAt: number }): void {
  completedSyncSignatures.set(uid, entry);
  if (typeof window !== 'undefined') {
    try {
      sessionStorage.setItem(`${SYNC_SIGNATURE_STORAGE_KEY}_${uid}`, JSON.stringify(entry));
    } catch {
      // ignore
    }
  }
}

function clearCompletedSyncSignatures(uid?: string): void {
  if (uid) {
    completedSyncSignatures.delete(uid);
    if (typeof window !== 'undefined') {
      try {
        sessionStorage.removeItem(`${SYNC_SIGNATURE_STORAGE_KEY}_${uid}`);
      } catch {
        // ignore
      }
    }
    return;
  }
  completedSyncSignatures.clear();
  if (typeof window !== 'undefined') {
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith(SYNC_SIGNATURE_STORAGE_KEY)) {
          sessionStorage.removeItem(k);
        }
      }
    } catch {
      // ignore
    }
  }
}

export function resetPushClientSessionState(uid?: string): void {
  if (uid) {
    prefsMemoryCache.delete(uid);
    inflightPrefsLoads.delete(uid);
    inflightSyncCalls.delete(uid);
    inflightReplays.delete(uid);
    lastReplayCompletedAt.delete(uid);
    pendingReconnectSyncUids.delete(uid);
    for (const key of Array.from(inflightStatusChecks.keys())) {
      if (key.startsWith(`${uid}:`)) {
        inflightStatusChecks.delete(key);
      }
    }
    clearCompletedSyncSignatures(uid);
    clearPushQuotaCooldown();
    return;
  }
  prefsMemoryCache.clear();
  inflightPrefsLoads.clear();
  inflightStatusChecks.clear();
  inflightSyncCalls.clear();
  inflightReplays.clear();
  lastReplayCompletedAt.clear();
  pendingReconnectSyncUids.clear();
  clearCompletedSyncSignatures();
  clearPushQuotaCooldown();
}

export function resetPushClientRuntimeCachesForTesting(): void {
  resetPushClientSessionState();
}

export function writeLocalPwaNotificationPrefs(
  uid: string | undefined,
  prefs: PwaNotificationPreferences,
  options?: { silent?: boolean }
): void {
  const cacheKey = uid || 'guest';
  prefsMemoryCache.set(cacheKey, { prefs, fetchedAt: Date.now() });
  if (typeof window === 'undefined') return;
  try {
    const storageKey = `${PREFS_STORAGE_PREFIX}${cacheKey}`;
    const nextSerialized = JSON.stringify(prefs);
    const prevSerialized = localStorage.getItem(storageKey);
    localStorage.setItem(storageKey, nextSerialized);
    if (!options?.silent && prevSerialized !== nextSerialized) {
      window.dispatchEvent(
        new CustomEvent('classhub_pwa_prefs_changed', {
          detail: { uid, prefs, skipServerCheck: true },
        })
      );
    }
  } catch {
    // ignore storage quota errors
  }
}

export async function loadPwaNotificationPreferences(
  uid?: string,
  options?: { forceServer?: boolean }
): Promise<PwaNotificationPreferences> {
  const local = readLocalPwaNotificationPrefs(uid);
  if (!uid || !db) return local;

  if (!options?.forceServer) {
    const cached = prefsMemoryCache.get(uid);
    if (cached && Date.now() - cached.fetchedAt < PREFS_CACHE_TTL_MS) {
      return { ...cached.prefs };
    }
  }

  const inflight = inflightPrefsLoads.get(uid);
  if (inflight) {
    return inflight;
  }

  const loadPromise = (async (): Promise<PwaNotificationPreferences> => {
    try {
      const snap = await getDoc(doc(db, 'users', uid));
      if (snap.exists()) {
        const data = snap.data();
        if (data?.notificationPreferences) {
          const normalized = normalizePwaNotificationPreferences(data.notificationPreferences);
          writeLocalPwaNotificationPrefs(uid, normalized, { silent: true });
          return normalized;
        }
      }
      prefsMemoryCache.set(uid, { prefs: local, fetchedAt: Date.now() });
    } catch {
      // fallback to local preferences
    } finally {
      inflightPrefsLoads.delete(uid);
    }
    return local;
  })();

  inflightPrefsLoads.set(uid, loadPromise);
  return loadPromise;
}

type RootServiceWorkerRegistrar = () => Promise<ServiceWorkerRegistration | null>;

let rootServiceWorkerRegistrar: RootServiceWorkerRegistrar | null = null;

/**
 * Stores the root `/sw.js` bootstrapper callback from `src/main.tsx` so push helpers can
 * recover/retry registration without duplicating service worker registration calls.
 */
export function setRootServiceWorkerRegistrar(registrar: RootServiceWorkerRegistrar | null): void {
  rootServiceWorkerRegistrar = registrar;
}

export interface PushAuthOverride {
  authStateReady?: () => Promise<void>;
  getCurrentUser?: () => { uid?: string; getIdToken: (forceRefresh?: boolean) => Promise<string> } | null;
}

let pushAuthOverride: PushAuthOverride | null = null;

/**
 * Optional test hook allowing deterministic verification of Firebase Auth readiness and token refresh.
 */
export function setPushAuthOverrideForTesting(override: PushAuthOverride | null): void {
  pushAuthOverride = override;
  resetPushClientRuntimeCachesForTesting();
}

type TokenResolutionResult =
  | { ok: true; token: string }
  | { ok: false; errorCode: 'FIREBASE_AUTH_MISSING' | 'FIREBASE_TOKEN_FAILED'; error: string };

async function resolveCallerIdToken(options?: {
  forceRefresh?: boolean;
  timeoutMs?: number;
}): Promise<TokenResolutionResult> {
  const timeoutMs = options?.timeoutMs ?? 3000;
  try {
    if (pushAuthOverride) {
      if (typeof pushAuthOverride.authStateReady === 'function') {
        await Promise.race([
          pushAuthOverride.authStateReady(),
          new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
        ]);
      }
      const user = pushAuthOverride.getCurrentUser ? pushAuthOverride.getCurrentUser() : null;
      if (!user) {
        return {
          ok: false,
          errorCode: 'FIREBASE_AUTH_MISSING',
          error: 'Sign in with your AWKUM ClassHub account to synchronize push notifications.',
        };
      }
      try {
        const token = await user.getIdToken(Boolean(options?.forceRefresh));
        if (!token || !String(token).trim()) {
          return {
            ok: false,
            errorCode: 'FIREBASE_TOKEN_FAILED',
            error: 'Unable to obtain a valid Firebase authentication token.',
          };
        }
        return { ok: true, token: String(token).trim() };
      } catch {
        return {
          ok: false,
          errorCode: 'FIREBASE_TOKEN_FAILED',
          error: 'Failed to refresh your Firebase authentication token. Please sign in again.',
        };
      }
    }

    const authClient = auth as (typeof auth & { authStateReady?: () => Promise<void> }) | null;
    if (!authClient) {
      return {
        ok: false,
        errorCode: 'FIREBASE_AUTH_MISSING',
        error: 'Sign in with your AWKUM ClassHub account to synchronize push notifications.',
      };
    }

    if (typeof authClient.authStateReady === 'function') {
      await Promise.race([
        authClient.authStateReady().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }

    const user = authClient.currentUser;
    if (!user) {
      return {
        ok: false,
        errorCode: 'FIREBASE_AUTH_MISSING',
        error: 'Sign in with your AWKUM ClassHub account to synchronize push notifications.',
      };
    }

    try {
      const token = await user.getIdToken(Boolean(options?.forceRefresh));
      if (!token || !String(token).trim()) {
        return {
          ok: false,
          errorCode: 'FIREBASE_TOKEN_FAILED',
          error: 'Unable to obtain a valid Firebase authentication token.',
        };
      }
      return { ok: true, token: String(token).trim() };
    } catch {
      return {
        ok: false,
        errorCode: 'FIREBASE_TOKEN_FAILED',
        error: 'Failed to refresh your Firebase authentication token. Please sign in again.',
      };
    }
  } catch {
    return {
      ok: false,
      errorCode: 'FIREBASE_TOKEN_FAILED',
      error: 'Unable to read Firebase authentication state.',
    };
  }
}

async function getCallerIdToken(forceRefresh = false): Promise<string | null> {
  const res = await resolveCallerIdToken({ forceRefresh });
  return res.ok ? res.token : null;
}

async function fetchWithTimeout(
  input: string,
  init?: RequestInit,
  timeoutMs = 15000
): Promise<Response> {
  if (typeof AbortController === 'undefined') {
    return fetch(input, init);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, {
      ...init,
      signal: init?.signal || controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function savePwaNotificationPreferences(
  uid: string | undefined,
  prefs: PwaNotificationPreferences
): Promise<{ success: boolean; error?: string }> {
  const normalized = normalizePwaNotificationPreferences(prefs);
  writeLocalPwaNotificationPrefs(uid, normalized);

  if (uid && db) {
    try {
      await setDoc(
        doc(db, 'users', uid),
        { notificationPreferences: normalized },
        { merge: true }
      );
    } catch {
      // ignore if user doc isn't writable yet; backend sync also attempted below
    }
  }

  try {
    const token = await getCallerIdToken();
    if (token) {
      let deviceKeyHash: string | null = null;
      if (isPushMessagingSupported()) {
        try {
          const registration = await getActiveRootServiceWorkerRegistration();
          const subscription = registration?.pushManager
            ? await registration.pushManager.getSubscription().catch(() => null)
            : null;
          if (subscription?.endpoint) {
            deviceKeyHash = await computeOpaqueDeviceKeyHash(subscription.endpoint);
          }
        } catch {
          // ignore browser lookup issues
        }
      }
      await fetchWithTimeout('/api/push/preferences', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          preferences: normalized,
          ...(deviceKeyHash ? { deviceKeyHash } : {}),
        }),
      });
    }
  } catch {
    // offline-safe
  }

  return { success: true };
}

/**
 * Validates and decodes an uncompressed P-256 VAPID public key (RFC 8292):
 * must be URL-safe base64 decoding to 65 bytes starting with `0x04`.
 */
export function validateAndDecodeVapidPublicKey(
  base64String: string
):
  | { ok: true; keyBytes: Uint8Array; normalizedKey: string }
  | { ok: false; errorCode: 'VAPID_KEY_INVALID'; error: string } {
  const clean = String(base64String || '').trim();
  if (!clean || !/^[A-Za-z0-9_-]+={0,2}$/.test(clean)) {
    return {
      ok: false,
      errorCode: 'VAPID_KEY_INVALID',
      error: 'Web Push VAPID public key is empty or not valid URL-safe Base64.',
    };
  }

  try {
    const unpadded = clean.replace(/=+$/, '');
    const padding = '='.repeat((4 - (unpadded.length % 4)) % 4);
    const base64 = (unpadded + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData =
      typeof window !== 'undefined' && typeof window.atob === 'function'
        ? window.atob(base64)
        : Buffer.from(base64, 'base64').toString('binary');
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i += 1) {
      outputArray[i] = rawData.charCodeAt(i);
    }

    if (outputArray.length !== 65 || outputArray[0] !== 0x04) {
      return {
        ok: false,
        errorCode: 'VAPID_KEY_INVALID',
        error: 'Web Push VAPID public key is not a valid 65-byte uncompressed P-256 key.',
      };
    }

    return { ok: true, keyBytes: outputArray, normalizedKey: unpadded };
  } catch {
    return {
      ok: false,
      errorCode: 'VAPID_KEY_INVALID',
      error: 'Web Push VAPID public key could not be decoded.',
    };
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const decoded = validateAndDecodeVapidPublicKey(base64String);
  if (!decoded.ok) {
    const err = new Error(decoded.error) as Error & { code?: PushSyncErrorCode };
    err.code = decoded.errorCode;
    throw err;
  }
  return decoded.keyBytes;
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Computes the same 20-char SHA-256 opaque device key hash used by the backend
 * to identify a device subscription without ever transmitting or logging the raw endpoint URL.
 */
export async function computeOpaqueDeviceKeyHash(endpoint: string): Promise<string | null> {
  const clean = String(endpoint || '').trim();
  if (!clean) return null;
  let normalized = clean;
  try {
    normalized = new URL(clean).toString();
  } catch {
    normalized = clean;
  }
  try {
    const subtle = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined;
    if (!subtle || typeof TextEncoder === 'undefined') return null;
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(normalized));
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex.slice(0, 20);
  } catch {
    return null;
  }
}

export function detectPwaDisplayMode(): 'standalone' | 'browser' {
  if (typeof window === 'undefined') return 'browser';
  try {
    const standaloneMatch =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches;
    const iosStandalone = Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
    return standaloneMatch || iosStandalone ? 'standalone' : 'browser';
  } catch {
    return 'browser';
  }
}

type ServiceWorkerResolutionResult =
  | { ok: true; registration: ServiceWorkerRegistration }
  | {
      ok: false;
      errorCode:
        | 'PUSH_UNSUPPORTED'
        | 'SERVICE_WORKER_REGISTRATION_FAILED'
        | 'SERVICE_WORKER_NOT_READY';
      swReady: boolean;
      error: string;
    };

async function waitForWorkerActivation(
  registration: ServiceWorkerRegistration,
  timeoutMs = 8000
): Promise<boolean> {
  if (registration.active) return true;
  const pendingWorker = registration.installing || registration.waiting;
  if (!pendingWorker) return false;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ready: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof pendingWorker.removeEventListener === 'function') {
        pendingWorker.removeEventListener('statechange', onStateChange);
      }
      resolve(ready);
    };
    const onStateChange = () => {
      if (registration.active || pendingWorker.state === 'activated') {
        done(true);
      } else if (pendingWorker.state === 'redundant') {
        done(false);
      }
    };
    const timer = setTimeout(() => done(Boolean(registration.active)), timeoutMs);
    if (typeof pendingWorker.addEventListener === 'function') {
      pendingWorker.addEventListener('statechange', onStateChange);
    }
  });
}

async function resolveActiveRootServiceWorker(timeoutMs = 8000): Promise<ServiceWorkerResolutionResult> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return {
      ok: false,
      errorCode: 'PUSH_UNSUPPORTED',
      swReady: false,
      error: 'Service workers are not supported in this browser.',
    };
  }

  try {
    const swContainer = navigator.serviceWorker;
    let registration =
      typeof swContainer.getRegistration === 'function'
        ? (await swContainer.getRegistration('/').catch(() => undefined)) ||
          (await swContainer.getRegistration().catch(() => undefined))
        : undefined;

    if (!registration && rootServiceWorkerRegistrar) {
      try {
        registration = (await rootServiceWorkerRegistrar()) || undefined;
      } catch {
        return {
          ok: false,
          errorCode: 'SERVICE_WORKER_REGISTRATION_FAILED',
          swReady: false,
          error: 'Failed to register the root service worker (/sw.js). Reload and retry.',
        };
      }
      if (!registration && typeof swContainer.getRegistration === 'function') {
        registration = (await swContainer.getRegistration('/').catch(() => undefined)) || undefined;
      }
      if (!registration) {
        return {
          ok: false,
          errorCode: 'SERVICE_WORKER_REGISTRATION_FAILED',
          swReady: false,
          error: 'Service worker registration failed for root scope "/".',
        };
      }
    }

    if (registration?.active && registration.pushManager) {
      return { ok: true, registration };
    }

    if (registration && (registration.installing || registration.waiting)) {
      const activated = await waitForWorkerActivation(registration, timeoutMs);
      if (activated && registration.active && registration.pushManager) {
        return { ok: true, registration };
      }
    }

    if ('ready' in swContainer && swContainer.ready) {
      const ready = await Promise.race([
        swContainer.ready.catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ]);
      if (ready?.active && ready.pushManager) {
        return { ok: true, registration: ready };
      }
      if (ready) {
        return {
          ok: false,
          errorCode: ready.pushManager ? 'SERVICE_WORKER_NOT_READY' : 'PUSH_UNSUPPORTED',
          swReady: Boolean(ready.active),
          error: ready.pushManager
            ? 'Service worker is still activating. Wait a moment and tap Sync Subscription.'
            : 'PushManager is unavailable on this browser service worker.',
        };
      }
    }

    if (!registration) {
      return {
        ok: false,
        errorCode: 'SERVICE_WORKER_REGISTRATION_FAILED',
        swReady: false,
        error: 'Root service worker (/sw.js) is not registered yet. Reload the page and retry.',
      };
    }

    return {
      ok: false,
      errorCode: 'SERVICE_WORKER_NOT_READY',
      swReady: Boolean(registration.active),
      error: 'Service worker is not active yet. Wait a moment and retry.',
    };
  } catch {
    return {
      ok: false,
      errorCode: 'SERVICE_WORKER_REGISTRATION_FAILED',
      swReady: false,
      error: 'Unable to access browser service worker registration.',
    };
  }
}

async function getActiveRootServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  const res = await resolveActiveRootServiceWorker();
  return res.ok ? res.registration : null;
}

export async function hasActivePushSubscription(): Promise<boolean> {
  if (!isPushMessagingSupported()) return false;
  try {
    const registration = await getActiveRootServiceWorkerRegistration();
    if (!registration?.pushManager) return false;
    const subscription = await registration.pushManager.getSubscription();
    const json = subscription?.toJSON?.();
    return Boolean(subscription?.endpoint && json?.keys?.p256dh && json?.keys?.auth);
  } catch {
    return false;
  }
}

export interface BrowserPushSubscriptionLike {
  endpoint: string;
  options?: {
    applicationServerKey?: ArrayBuffer | ArrayBufferView | null;
  };
  toJSON: () => {
    endpoint?: string;
    expirationTime?: number | null;
    keys?: { p256dh?: string; auth?: string };
  };
  unsubscribe: () => Promise<boolean>;
}

export interface PushManagerLike {
  getSubscription: () => Promise<BrowserPushSubscriptionLike | null>;
  subscribe: (options: {
    userVisibleOnly: boolean;
    applicationServerKey: BufferSource;
  }) => Promise<BrowserPushSubscriptionLike>;
}

/**
 * Pure, testable PushSubscription reconciliation logic:
 * - Reuses existing valid subscription if VAPID public key matches (prevents duplicates).
 * - Unsubscribes and re-subscribes ONLY when subscription is missing, corrupt, or VAPID key mismatches.
 */
export async function reconcileBrowserPushSubscription(params: {
  pushManager: PushManagerLike;
  vapidPublicKey: string;
}): Promise<{
  subscription: BrowserPushSubscriptionLike;
  reused: boolean;
  repaired: boolean;
  previousEndpoint?: string;
}> {
  const expectedAppKey = urlBase64ToUint8Array(params.vapidPublicKey);
  let subscription = await params.pushManager.getSubscription();
  let reused = false;
  let repaired = false;
  let previousEndpoint: string | undefined;

  if (subscription) {
    const json = subscription.toJSON?.();
    const hasValidKeys = Boolean(
      subscription.endpoint &&
        subscription.endpoint.startsWith('https://') &&
        json?.keys?.p256dh &&
        json?.keys?.auth
    );

    let keyMatches = true;
    const currentAppKeyBuf = subscription.options?.applicationServerKey;
    if (currentAppKeyBuf) {
      const currentAppKey =
        currentAppKeyBuf instanceof Uint8Array
          ? currentAppKeyBuf
          : ArrayBuffer.isView(currentAppKeyBuf)
            ? new Uint8Array(
                currentAppKeyBuf.buffer,
                currentAppKeyBuf.byteOffset,
                currentAppKeyBuf.byteLength
              )
            : new Uint8Array(currentAppKeyBuf);
      keyMatches = uint8ArraysEqual(currentAppKey, expectedAppKey);
    }

    if (!hasValidKeys || !keyMatches) {
      if (subscription.endpoint && subscription.endpoint.startsWith('https://')) {
        previousEndpoint = subscription.endpoint;
      }
      await subscription.unsubscribe().catch(() => false);
      subscription = null;
      repaired = true;
    } else {
      reused = true;
    }
  }

  if (!subscription) {
    try {
      subscription = await params.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: expectedAppKey as unknown as BufferSource,
      });
    } catch (err: any) {
      const subscribeErr = new Error(
        `Browser PushManager.subscribe failed${err?.name ? ` (${String(err.name)})` : ''}.`
      ) as Error & { code?: PushSyncErrorCode };
      subscribeErr.code = 'PUSH_SUBSCRIBE_FAILED';
      throw subscribeErr;
    }

    const subJson = subscription?.toJSON?.();
    if (
      !subscription?.endpoint ||
      !subscription.endpoint.startsWith('https://') ||
      !subJson?.keys?.p256dh ||
      !subJson?.keys?.auth
    ) {
      const invalidSubErr = new Error(
        'Browser PushSubscription did not include valid HTTPS endpoint and encryption keys.'
      ) as Error & { code?: PushSyncErrorCode };
      invalidSubErr.code = 'PUSH_SUBSCRIBE_FAILED';
      throw invalidSubErr;
    }
  }

  return { subscription, reused, repaired, previousEndpoint };
}

export async function inspectPushSubscriptionLifecycle(options?: {
  verifyWithServer?: boolean;
  force?: boolean;
}): Promise<PushSubscriptionDiagnostics> {
  const supported = isPushMessagingSupported();
  const permission = getBrowserNotificationPermission();

  if (!supported || permission === 'unsupported') {
    return {
      status: 'unsupported',
      statusLabel: getPushSubscriptionStatusLabel('unsupported'),
      supported: false,
      permission: 'unsupported',
      swReady: false,
      hasBrowserSubscription: false,
      serverSynced: false,
      vapidConfigured: null,
      activeDeviceCount: 0,
      errorCode: 'PUSH_UNSUPPORTED',
    };
  }

  if (permission === 'denied') {
    return {
      status: 'permission_denied',
      statusLabel: getPushSubscriptionStatusLabel('permission_denied'),
      supported: true,
      permission: 'denied',
      swReady: false,
      hasBrowserSubscription: false,
      serverSynced: false,
      vapidConfigured: null,
      activeDeviceCount: 0,
      errorCode: 'PERMISSION_DENIED',
    };
  }

  if (permission !== 'granted') {
    return {
      status: 'permission_default',
      statusLabel: getPushSubscriptionStatusLabel('permission_default'),
      supported: true,
      permission: 'default',
      swReady: false,
      hasBrowserSubscription: false,
      serverSynced: false,
      vapidConfigured: null,
      activeDeviceCount: 0,
      errorCode: 'PERMISSION_NOT_GRANTED',
    };
  }

  if (isPushDeviceOffline()) {
    let swReady = false;
    let hasBrowserSubscription = false;
    try {
      const swContainer = navigator.serviceWorker;
      const registration =
        typeof swContainer?.getRegistration === 'function'
          ? (await swContainer.getRegistration('/').catch(() => undefined)) ||
            (await swContainer.getRegistration().catch(() => undefined))
          : undefined;
      swReady = Boolean(registration?.active);
      const subscription = registration?.pushManager
        ? await registration.pushManager.getSubscription().catch(() => null)
        : null;
      const subJson = subscription?.toJSON?.();
      hasBrowserSubscription = Boolean(
        subscription?.endpoint &&
          subscription.endpoint.startsWith('https://') &&
          subJson?.keys?.p256dh &&
          subJson?.keys?.auth
      );
    } catch {
      // Ignore offline SW inspection exceptions
    }
    return {
      status: 'offline_paused',
      statusLabel: getPushSubscriptionStatusLabel('offline_paused'),
      supported: true,
      permission: 'granted',
      swReady,
      hasBrowserSubscription,
      serverSynced: false,
      vapidConfigured: null,
      activeDeviceCount: 0,
    };
  }

  const swRes = await resolveActiveRootServiceWorker();
  if (!swRes.ok) {
    const isRegFailed = swRes.errorCode === 'SERVICE_WORKER_REGISTRATION_FAILED';
    return {
      status: isRegFailed ? 'sync_failed' : 'granted_no_subscription',
      statusLabel: getPushSubscriptionStatusLabel(
        isRegFailed ? 'sync_failed' : 'granted_no_subscription'
      ),
      supported: true,
      permission: 'granted',
      swReady: swRes.swReady,
      hasBrowserSubscription: false,
      serverSynced: false,
      vapidConfigured: null,
      activeDeviceCount: 0,
      error: swRes.error,
      errorCode: swRes.errorCode,
      failureStage: 'service_worker',
    };
  }

  const registration = swRes.registration;
  const swReady = Boolean(registration.active);
  const subscription = await registration.pushManager.getSubscription().catch(() => null);
  const subJson = subscription?.toJSON?.();
  const hasBrowserSubscription = Boolean(
    subscription?.endpoint &&
      subscription.endpoint.startsWith('https://') &&
      subJson?.keys?.p256dh &&
      subJson?.keys?.auth
  );

  if (!hasBrowserSubscription || !subscription) {
    return {
      status: 'granted_no_subscription',
      statusLabel: getPushSubscriptionStatusLabel('granted_no_subscription'),
      supported: true,
      permission: 'granted',
      swReady,
      hasBrowserSubscription: false,
      serverSynced: false,
      vapidConfigured: null,
      activeDeviceCount: 0,
    };
  }

  if (options?.verifyWithServer === false) {
    return {
      status: 'active_synced',
      statusLabel: getPushSubscriptionStatusLabel('active_synced'),
      supported: true,
      permission: 'granted',
      swReady,
      hasBrowserSubscription: true,
      serverSynced: true,
      vapidConfigured: null,
      activeDeviceCount: 1,
    };
  }

  const currentUid =
    String(
      (pushAuthOverride?.getCurrentUser?.()?.uid ??
        (auth as { currentUser?: { uid?: string } } | null)?.currentUser?.uid ??
        '')
    ).trim() || 'anonymous';

  if (options?.force) {
    clearPushQuotaCooldown();
  } else {
    const activeCooldown = getActiveQuotaCooldown();
    if (activeCooldown) {
      const remainingSeconds = Math.max(1, Math.ceil((activeCooldown.untilMs - Date.now()) / 1000));
      return {
        status: 'sync_failed',
        statusLabel: getPushSubscriptionStatusLabel('sync_failed'),
        supported: true,
        permission: 'granted',
        swReady,
        hasBrowserSubscription: true,
        serverSynced: false,
        vapidConfigured: null,
        activeDeviceCount: 0,
        error: activeCooldown.error,
        errorCode: 'SUBSCRIPTION_STATUS_FAILED',
        serverErrorCode: activeCooldown.serverErrorCode,
        correlationId: activeCooldown.correlationId,
        failureStage: 'subscription_status',
        httpStatus: activeCooldown.httpStatus,
        retryAfterSeconds: activeCooldown.retryAfterSeconds ?? remainingSeconds,
      };
    }

    // If an active background sync is already in-flight for this UID, share its result
    // instead of firing an overlapping GET /api/push/subscription-status read.
    const activeInflightSync = currentUid !== 'anonymous' ? inflightSyncCalls.get(currentUid) : undefined;
    if (activeInflightSync) {
      const syncRes = await activeInflightSync;
      if (syncRes.pushSubscribed) {
        return {
          status: 'active_synced',
          statusLabel: getPushSubscriptionStatusLabel('active_synced'),
          supported: true,
          permission: 'granted',
          swReady,
          hasBrowserSubscription: true,
          serverSynced: true,
          vapidConfigured: true,
          activeDeviceCount: 1,
        };
      }
      if (syncRes.httpStatus) {
        return {
          status: 'sync_failed',
          statusLabel: getPushSubscriptionStatusLabel('sync_failed'),
          supported: true,
          permission: 'granted',
          swReady,
          hasBrowserSubscription: true,
          serverSynced: false,
          vapidConfigured: null,
          activeDeviceCount: 0,
          error: syncRes.error,
          errorCode: syncRes.errorCode || 'SUBSCRIPTION_STATUS_FAILED',
          failureStage: 'subscription_save',
          httpStatus: syncRes.httpStatus,
          retryAfterSeconds: syncRes.retryAfterSeconds,
        };
      }
    }
  }

  const dedupeKey = `${currentUid}:${subscription.endpoint}:${options?.force ? 'force' : 'normal'}`;
  const existingInflight = inflightStatusChecks.get(dedupeKey);
  if (existingInflight) {
    return existingInflight;
  }

  const statusPromise = (async (): Promise<PushSubscriptionDiagnostics> => {
    try {
      let tokenRes = await resolveCallerIdToken();
      if (!tokenRes.ok) {
        return {
          status: 'sync_failed',
          statusLabel: getPushSubscriptionStatusLabel('sync_failed'),
          supported: true,
          permission: 'granted',
          swReady,
          hasBrowserSubscription: true,
          serverSynced: false,
          vapidConfigured: null,
          activeDeviceCount: 0,
          error: tokenRes.error,
          errorCode: tokenRes.errorCode,
          failureStage: 'firebase_auth',
        };
      }

      const deviceKeyHash = await computeOpaqueDeviceKeyHash(subscription.endpoint);
      const query = deviceKeyHash ? `?deviceKeyHash=${encodeURIComponent(deviceKeyHash)}` : '';

      let res = await fetchWithTimeout(`/api/push/subscription-status${query}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${tokenRes.token}`,
          Accept: 'application/json',
        },
        cache: 'no-store',
      });

      if (res.status === 401) {
        const refreshedToken = await resolveCallerIdToken({ forceRefresh: true });
        if (refreshedToken.ok) {
          tokenRes = refreshedToken;
          res = await fetchWithTimeout(`/api/push/subscription-status${query}`, {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${refreshedToken.token}`,
              Accept: 'application/json',
            },
            cache: 'no-store',
          });
        }
      }

      if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        const serverErrorCode =
          errJson && typeof errJson.code === 'string' ? errJson.code : undefined;
        const correlationId =
          errJson && typeof errJson.correlationId === 'string' ? errJson.correlationId : undefined;
        const retryAfterSeconds = parseRetryAfterSeconds(res, errJson);
        const errMessage =
          (errJson && typeof errJson.error === 'string' && errJson.error) ||
          `Unable to verify server push registration (HTTP ${res.status}).`;

        if (isQuotaOrRateLimitHttpStatus(res.status, serverErrorCode)) {
          recordQuotaExhaustionCooldown({
            httpStatus: res.status,
            errorCode: 'SUBSCRIPTION_STATUS_FAILED',
            serverErrorCode,
            correlationId,
            retryAfterSeconds,
            error: errMessage,
          });
        }

        return {
          status: 'sync_failed',
          statusLabel: getPushSubscriptionStatusLabel('sync_failed'),
          supported: true,
          permission: 'granted',
          swReady,
          hasBrowserSubscription: true,
          serverSynced: false,
          vapidConfigured: null,
          activeDeviceCount: 0,
          error: errMessage,
          errorCode: 'SUBSCRIPTION_STATUS_FAILED',
          serverErrorCode,
          correlationId,
          failureStage: 'subscription_status',
          httpStatus: res.status,
          retryAfterSeconds,
        };
      }

      clearPushQuotaCooldown();
      const data = await res.json().catch(() => null);
      const activeDeviceCount = Number(data?.activeDeviceCount || 0);
      const vapidConfigured = typeof data?.vapidConfigured === 'boolean' ? data.vapidConfigured : null;
      const serverSynced = Boolean(
        deviceKeyHash ? data?.currentDeviceMatched : data?.subscriptionExists
      );

      if (!serverSynced) {
        return {
          status: 'sync_failed',
          statusLabel: getPushSubscriptionStatusLabel('sync_failed'),
          supported: true,
          permission: 'granted',
          swReady,
          hasBrowserSubscription: true,
          serverSynced: false,
          vapidConfigured,
          activeDeviceCount,
          error:
            'This device has a browser push subscription, but it is not saved on the server yet. Tap Sync Subscription to register it.',
          errorCode: 'SUBSCRIPTION_NOT_FOUND',
          failureStage: 'server_record_check',
        };
      }

      return {
        status: 'active_synced',
        statusLabel: getPushSubscriptionStatusLabel('active_synced'),
        supported: true,
        permission: 'granted',
        swReady,
        hasBrowserSubscription: true,
        serverSynced: true,
        vapidConfigured,
        activeDeviceCount,
      };
    } catch (err: any) {
      if (isPushDeviceOffline()) {
        return {
          status: 'offline_paused',
          statusLabel: getPushSubscriptionStatusLabel('offline_paused'),
          supported: true,
          permission: 'granted',
          swReady,
          hasBrowserSubscription: true,
          serverSynced: false,
          vapidConfigured: null,
          activeDeviceCount: 0,
        };
      }
      const isTimeout = err?.name === 'AbortError';
      return {
        status: 'sync_failed',
        statusLabel: getPushSubscriptionStatusLabel('sync_failed'),
        supported: true,
        permission: 'granted',
        swReady,
        hasBrowserSubscription: true,
        serverSynced: false,
        vapidConfigured: null,
        activeDeviceCount: 0,
        error: isTimeout
          ? 'Timed out while verifying server push subscription status. Please retry.'
          : 'Network error while verifying server push subscription status.',
        errorCode: 'SUBSCRIPTION_STATUS_FAILED',
        failureStage: 'subscription_status',
      };
    } finally {
      inflightStatusChecks.delete(dedupeKey);
    }
  })();

  inflightStatusChecks.set(dedupeKey, statusPromise);
  return statusPromise;
}

export async function ensureActivePushSubscription(params: {
  uid?: string;
  email?: string;
  role?: string;
  roles?: string[];
  gender?: StudentGender | null;
  isCR?: boolean;
  isGR?: boolean;
  classId?: string | null;
  sectionId?: string | null;
  assignedClass?: string | null;
  preferences: PwaNotificationPreferences;
}): Promise<{
  ok: boolean;
  status: PushSubscriptionStatus;
  reused: boolean;
  repaired: boolean;
  hasBrowserSubscription?: boolean;
  serverSynced?: boolean;
  error?: string;
  errorCode?: PushSyncErrorCode;
  serverErrorCode?: string;
  correlationId?: string;
  failureStage?: string;
  httpStatus?: number;
  retryAfterSeconds?: number;
}> {
  if (!isPushMessagingSupported()) {
    return {
      ok: false,
      status: 'unsupported',
      reused: false,
      repaired: false,
      hasBrowserSubscription: false,
      serverSynced: false,
      error: 'This browser does not support Web Push notifications.',
      errorCode: 'PUSH_UNSUPPORTED',
      failureStage: 'feature_support',
    };
  }

  const permission = getBrowserNotificationPermission();
  if (permission !== 'granted') {
    return {
      ok: false,
      status: permission === 'denied' ? 'permission_denied' : 'permission_default',
      reused: false,
      repaired: false,
      hasBrowserSubscription: false,
      serverSynced: false,
      error:
        permission === 'denied'
          ? 'Notifications are blocked in your browser settings.'
          : 'Notification permission has not been granted yet.',
      errorCode: permission === 'denied' ? 'PERMISSION_DENIED' : 'PERMISSION_NOT_GRANTED',
      failureStage: 'permission',
    };
  }

  if (isPushDeviceOffline()) {
    let hasBrowserSubscription = false;
    try {
      const swContainer = navigator.serviceWorker;
      const existingReg =
        typeof swContainer?.getRegistration === 'function'
          ? (await swContainer.getRegistration('/').catch(() => undefined)) ||
            (await swContainer.getRegistration().catch(() => undefined))
          : undefined;
      const existingSub = existingReg?.pushManager
        ? await existingReg.pushManager.getSubscription().catch(() => null)
        : null;
      hasBrowserSubscription = Boolean(existingSub?.endpoint?.startsWith('https://'));
    } catch {
      // Ignore offline check issues
    }
    return {
      ok: false,
      status: 'offline_paused',
      reused: false,
      repaired: false,
      hasBrowserSubscription,
      serverSynced: false,
    };
  }

  // Steps 3-5: Root service worker registration & active PushManager
  const swRes = await resolveActiveRootServiceWorker();
  if (!swRes.ok) {
    return {
      ok: false,
      status: 'sync_failed',
      reused: false,
      repaired: false,
      hasBrowserSubscription: false,
      serverSynced: false,
      error: swRes.error,
      errorCode: swRes.errorCode,
      failureStage: 'service_worker',
    };
  }
  const registration = swRes.registration;

  // Steps 6-7: Fetch and strictly validate VAPID public key (65-byte uncompressed P-256 starting with 0x04)
  let publicKey = '';
  try {
    const keyRes = await fetchWithTimeout('/api/push/vapid-public-key', { cache: 'no-store' });
    if (!keyRes.ok) {
      const errJson = await keyRes.json().catch(() => null);
      return {
        ok: false,
        status: 'sync_failed',
        reused: false,
        repaired: false,
        hasBrowserSubscription: false,
        serverSynced: false,
        error:
          (errJson && typeof errJson.error === 'string' && errJson.error) ||
          `Server Web Push VAPID public key is unavailable (HTTP ${keyRes.status}).`,
        errorCode: 'VAPID_KEY_FETCH_FAILED',
        failureStage: 'vapid_fetch',
        httpStatus: keyRes.status,
      };
    }

    const keyJson = await keyRes.json().catch(() => null);
    publicKey = String(keyJson?.publicKey || '').trim();
  } catch (err: any) {
    if (isPushDeviceOffline()) {
      return {
        ok: false,
        status: 'offline_paused',
        reused: false,
        repaired: false,
        hasBrowserSubscription: false,
        serverSynced: false,
      };
    }
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      status: 'sync_failed',
      reused: false,
      repaired: false,
      hasBrowserSubscription: false,
      serverSynced: false,
      error: isTimeout
        ? 'Timed out while fetching the server Web Push VAPID public key.'
        : 'Network error while fetching the server Web Push VAPID public key.',
      errorCode: 'VAPID_KEY_FETCH_FAILED',
      failureStage: 'vapid_fetch',
    };
  }

  const vapidCheck = validateAndDecodeVapidPublicKey(publicKey);
  if (!vapidCheck.ok) {
    return {
      ok: false,
      status: 'sync_failed',
      reused: false,
      repaired: false,
      hasBrowserSubscription: false,
      serverSynced: false,
      error: vapidCheck.error,
      errorCode: 'VAPID_KEY_INVALID',
      failureStage: 'vapid_validation',
    };
  }

  // Steps 8-11: Reconcile existing subscription or call PushManager.subscribe()
  let subscription: BrowserPushSubscriptionLike;
  let reused = false;
  let repaired = false;
  let previousEndpoint: string | undefined;
  try {
    const reconciled = await reconcileBrowserPushSubscription({
      pushManager: registration.pushManager as unknown as PushManagerLike,
      vapidPublicKey: publicKey,
    });
    subscription = reconciled.subscription;
    reused = reconciled.reused;
    repaired = reconciled.repaired;
    previousEndpoint = reconciled.previousEndpoint;
  } catch (err: any) {
    const code: PushSyncErrorCode =
      err?.code === 'VAPID_KEY_INVALID' ? 'VAPID_KEY_INVALID' : 'PUSH_SUBSCRIBE_FAILED';
    return {
      ok: false,
      status: 'sync_failed',
      reused: false,
      repaired: false,
      hasBrowserSubscription: false,
      serverSynced: false,
      error:
        (typeof err?.message === 'string' && err.message) ||
        'Browser failed to create a Web Push subscription.',
      errorCode: code,
      failureStage: code === 'VAPID_KEY_INVALID' ? 'vapid_validation' : 'push_subscribe',
    };
  }

  const subPayload = subscription.toJSON?.();
  if (
    !subPayload?.endpoint ||
    !subPayload.endpoint.startsWith('https://') ||
    !subPayload.keys?.p256dh ||
    !subPayload.keys?.auth
  ) {
    return {
      ok: false,
      status: 'sync_failed',
      reused,
      repaired,
      hasBrowserSubscription: false,
      serverSynced: false,
      error: 'Browser PushSubscription.toJSON() did not produce valid HTTPS endpoint and keys.',
      errorCode: 'PUSH_SUBSCRIBE_FAILED',
      failureStage: 'push_subscribe',
    };
  }

  // Step 12: Await Firebase Auth readiness and obtain fresh ID token
  let tokenRes = await resolveCallerIdToken({ forceRefresh: false });
  if (!tokenRes.ok) {
    return {
      ok: false,
      status: 'sync_failed',
      reused,
      repaired,
      hasBrowserSubscription: true,
      serverSynced: false,
      error: tokenRes.error,
      errorCode: tokenRes.errorCode,
      failureStage: 'firebase_auth',
    };
  }

  // Steps 13-15: Persist subscription to backend + Firestore (with single force-refresh retry on 401)
  const requestBody = JSON.stringify({
    subscription: subPayload,
    displayMode: detectPwaDisplayMode(),
    preferences: params.preferences,
  });

  let subRes: Response;
  try {
    subRes = await fetchWithTimeout('/api/push/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenRes.token}`,
      },
      body: requestBody,
    });

    if (subRes.status === 401) {
      const refreshed = await resolveCallerIdToken({ forceRefresh: true });
      if (!refreshed.ok) {
        return {
          ok: false,
          status: 'sync_failed',
          reused,
          repaired,
          hasBrowserSubscription: true,
          serverSynced: false,
          error: refreshed.error,
          errorCode: refreshed.errorCode,
          failureStage: 'firebase_auth',
          httpStatus: 401,
        };
      }
      tokenRes = refreshed;
      subRes = await fetchWithTimeout('/api/push/subscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${refreshed.token}`,
        },
        body: requestBody,
      });
    }
  } catch (err: any) {
    if (isPushDeviceOffline()) {
      return {
        ok: false,
        status: 'offline_paused',
        reused,
        repaired,
        hasBrowserSubscription: true,
        serverSynced: false,
      };
    }
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      status: 'sync_failed',
      reused,
      repaired,
      hasBrowserSubscription: true,
      serverSynced: false,
      error: isTimeout
        ? 'Timed out while saving push subscription to the server. Please retry.'
        : 'Network error while saving push subscription to the server.',
      errorCode: 'SUBSCRIPTION_SAVE_FAILED',
      failureStage: 'subscription_save',
    };
  }

  if (!subRes.ok) {
    const errJson = await subRes.json().catch(() => null);
    const serverErrorCode =
      errJson && typeof errJson.code === 'string' ? errJson.code : undefined;
    const correlationId =
      errJson && typeof errJson.correlationId === 'string' ? errJson.correlationId : undefined;
    const retryAfterSeconds = parseRetryAfterSeconds(subRes, errJson);
    const errMessage =
      (errJson && typeof errJson.error === 'string' && errJson.error) ||
      `Server rejected push subscription sync (HTTP ${subRes.status}).`;

    if (isQuotaOrRateLimitHttpStatus(subRes.status, serverErrorCode)) {
      recordQuotaExhaustionCooldown({
        httpStatus: subRes.status,
        errorCode: 'SUBSCRIPTION_SAVE_FAILED',
        serverErrorCode,
        correlationId,
        retryAfterSeconds,
        error: errMessage,
      });
    }

    return {
      ok: false,
      status: 'sync_failed',
      reused,
      repaired,
      hasBrowserSubscription: true,
      serverSynced: false,
      error: errMessage,
      errorCode: 'SUBSCRIPTION_SAVE_FAILED',
      serverErrorCode,
      correlationId,
      failureStage: 'subscription_save',
      httpStatus: subRes.status,
      retryAfterSeconds,
    };
  }

  const subJson = await subRes.json().catch(() => null);
  const serverDeviceKeyHash =
    typeof subJson?.deviceKeyHash === 'string' && /^[a-f0-9]{12,40}$/i.test(subJson.deviceKeyHash.trim())
      ? subJson.deviceKeyHash.trim().toLowerCase()
      : null;
  const confirmedSaved =
    subJson?.saved === true &&
    Boolean((typeof subJson?.id === 'string' && subJson.id.trim()) || serverDeviceKeyHash);

  if (!confirmedSaved) {
    return {
      ok: false,
      status: 'sync_failed',
      reused,
      repaired,
      hasBrowserSubscription: true,
      serverSynced: false,
      error: 'Push subscription response did not confirm server persistence.',
      errorCode: 'SUBSCRIPTION_SAVE_FAILED',
      failureStage: 'subscription_save',
      httpStatus: subRes.status,
    };
  }

  clearPushQuotaCooldown();

  if (repaired && previousEndpoint && previousEndpoint !== subPayload.endpoint) {
    await fetchWithTimeout('/api/push/unsubscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenRes.token}`,
      },
      body: JSON.stringify({ endpoint: previousEndpoint }),
    }).catch(() => {});
  }

  return {
    ok: true,
    status: 'active_synced',
    reused,
    repaired,
    hasBrowserSubscription: true,
    serverSynced: true,
  };
}

export async function enablePwaDeviceNotifications(params: {
  uid: string;
  email?: string;
  role: string;
  roles?: string[];
  gender?: StudentGender | null;
  isCR?: boolean;
  isGR?: boolean;
  classId?: string | null;
  sectionId?: string | null;
  assignedClass?: string | null;
  preferences: PwaNotificationPreferences;
}): Promise<{
  success: boolean;
  permission: NotificationPermission | 'unsupported';
  pushSubscribed: boolean;
  pushStatus: PushSubscriptionStatus;
  error?: string;
  errorCode?: PushSyncErrorCode;
  httpStatus?: number;
  retryAfterSeconds?: number;
}> {
  if (!isPushMessagingSupported()) {
    return {
      success: false,
      permission: 'unsupported',
      pushSubscribed: false,
      pushStatus: 'unsupported',
      error: 'This browser does not support Web Push device notifications.',
      errorCode: 'PUSH_UNSUPPORTED',
    };
  }

  let permission: NotificationPermission = Notification.permission;
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = 'denied';
    }
  }

  if (permission !== 'granted') {
    const disabledPrefs = { ...params.preferences, enabled: false };
    await savePwaNotificationPreferences(params.uid, disabledPrefs);
    return {
      success: false,
      permission,
      pushSubscribed: false,
      pushStatus: permission === 'denied' ? 'permission_denied' : 'permission_default',
      error:
        permission === 'denied'
          ? 'Notifications are blocked in your browser settings. Allow notifications for this site and try again.'
          : 'Notification permission was not granted.',
      errorCode: permission === 'denied' ? 'PERMISSION_DENIED' : 'PERMISSION_NOT_GRANTED',
    };
  }

  // Explicit user action resets any transient quota cooldown so the user can retry immediately.
  clearPushQuotaCooldown();

  const nextPrefs: PwaNotificationPreferences = {
    ...normalizePwaNotificationPreferences(params.preferences),
    enabled: true,
  };

  if (isPushDeviceOffline()) {
    pendingReconnectSyncUids.add(params.uid);
    writeLocalPwaNotificationPrefs(params.uid, nextPrefs, { silent: true });
    return {
      success: false,
      permission: 'granted',
      pushSubscribed: false,
      pushStatus: 'offline_paused',
    };
  }

  const syncRes = await ensureActivePushSubscription({
    ...params,
    preferences: nextPrefs,
  });

  if (syncRes.ok) {
    pendingReconnectSyncUids.delete(params.uid);
    await savePwaNotificationPreferences(params.uid, nextPrefs);
    const activeReg = await getActiveRootServiceWorkerRegistration().catch(() => null);
    const activeSub = activeReg?.pushManager
      ? await activeReg.pushManager.getSubscription().catch(() => null)
      : null;
    if (activeSub?.endpoint) {
      writeCompletedSyncSignature(params.uid, {
        sig: buildPushSyncSignature(params.uid, nextPrefs, activeSub.endpoint),
        endpoint: activeSub.endpoint,
        syncedAt: Date.now(),
      });
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('classhub_pwa_prefs_changed', {
          detail: { uid: params.uid, prefs: nextPrefs, pushSubscribed: true },
        })
      );
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === true) {
      void replayMissedOfflineNotifications({ uid: params.uid, prefs: nextPrefs });
    }
  } else {
    writeLocalPwaNotificationPrefs(params.uid, nextPrefs, { silent: true });
  }

  return {
    success: syncRes.ok,
    permission: 'granted',
    pushSubscribed: syncRes.ok,
    pushStatus: syncRes.status,
    error: syncRes.ok || syncRes.status === 'offline_paused' ? undefined : syncRes.error,
    errorCode: syncRes.ok || syncRes.status === 'offline_paused' ? undefined : syncRes.errorCode,
    httpStatus: syncRes.httpStatus,
    retryAfterSeconds: syncRes.ok ? undefined : syncRes.retryAfterSeconds,
  };
}

function buildPushSyncSignature(
  uid: string,
  prefs: PwaNotificationPreferences,
  endpoint: string
): string {
  // POST /api/push/subscribe transmits only subscription, displayMode, and preferences;
  // academic role/classId/sectionId are resolved authoritatively from Firestore users/{uid}.
  // Keying solely on client-transmitted fields prevents duplicate syncs across enrollment hydration or portal switching.
  return JSON.stringify([
    uid,
    detectPwaDisplayMode(),
    endpoint,
    prefs,
  ]);
}

/**
 * Non-prompting background subscription verification & healing on portal boot / PWA launch.
 * Ensures installed PWAs and browser tabs always have a live PushSubscription synced to Firestore
 * whenever OS permission is already granted and alerts are not paused by the user.
 */
export async function syncExistingPushSubscription(params: {
  uid: string;
  email?: string;
  role: string;
  roles?: string[];
  gender?: StudentGender | null;
  isCR?: boolean;
  isGR?: boolean;
  classId?: string | null;
  sectionId?: string | null;
  assignedClass?: string | null;
  replayMissedOnSync?: boolean;
  forceReplayMissed?: boolean;
}): Promise<{
  permission: NotificationPermission | 'unsupported';
  pushSubscribed: boolean;
  pushStatus: PushSubscriptionStatus;
  error?: string;
  errorCode?: PushSyncErrorCode;
  httpStatus?: number;
  retryAfterSeconds?: number;
}> {
  const permission = getBrowserNotificationPermission();
  if (!isPushMessagingSupported() || permission === 'unsupported') {
    return {
      permission: 'unsupported',
      pushSubscribed: false,
      pushStatus: 'unsupported',
      errorCode: 'PUSH_UNSUPPORTED',
    };
  }
  if (permission === 'denied') {
    return {
      permission: 'denied',
      pushSubscribed: false,
      pushStatus: 'permission_denied',
      errorCode: 'PERMISSION_DENIED',
    };
  }
  if (permission !== 'granted') {
    return {
      permission: 'default',
      pushSubscribed: false,
      pushStatus: 'permission_default',
      errorCode: 'PERMISSION_NOT_GRANTED',
    };
  }

  if (isPushDeviceOffline()) {
    pendingReconnectSyncUids.add(params.uid);
    return {
      permission,
      pushSubscribed: false,
      pushStatus: 'offline_paused',
    };
  }

  const activeCooldown = getActiveQuotaCooldown();
  if (activeCooldown) {
    const remainingSeconds = Math.max(1, Math.ceil((activeCooldown.untilMs - Date.now()) / 1000));
    return {
      permission,
      pushSubscribed: false,
      pushStatus: 'sync_failed',
      error: activeCooldown.error,
      errorCode: activeCooldown.errorCode,
      httpStatus: activeCooldown.httpStatus,
      retryAfterSeconds: activeCooldown.retryAfterSeconds ?? remainingSeconds,
    };
  }

  const inflightKey = params.uid;
  const existingInflight = inflightSyncCalls.get(inflightKey);
  if (existingInflight) {
    return existingInflight;
  }

  const syncPromise = (async () => {
    try {
      const prefs = await loadPwaNotificationPreferences(params.uid);
      if (!prefs.enabled) {
        return { permission, pushSubscribed: false, pushStatus: 'granted_no_subscription' as PushSubscriptionStatus };
      }

      const wasPausedOffline = pendingReconnectSyncUids.delete(params.uid);

      // Fast local check before hitting /api/push/vapid-public-key and POST /subscribe:
      // if this device endpoint & preferences already completed sync recently for this UID, skip redundant network & Firestore writes.
      const reg = await getActiveRootServiceWorkerRegistration().catch(() => null);
      const browserSub = reg?.pushManager
        ? await reg.pushManager.getSubscription().catch(() => null)
        : null;
      const browserSubJson = browserSub?.toJSON?.();
      const browserEndpoint =
        browserSub?.endpoint &&
        browserSub.endpoint.startsWith('https://') &&
        browserSubJson?.keys?.p256dh &&
        browserSubJson?.keys?.auth
          ? browserSub.endpoint
          : '';

      if (browserEndpoint) {
        const sig = buildPushSyncSignature(params.uid, prefs, browserEndpoint);
        const lastSynced = readCompletedSyncSignature(params.uid);
        if (lastSynced && lastSynced.sig === sig && lastSynced.endpoint === browserEndpoint) {
          if (
            params.replayMissedOnSync !== false &&
            (params.forceReplayMissed || wasPausedOffline || (typeof navigator !== 'undefined' && navigator.onLine === true))
          ) {
            void replayMissedOfflineNotifications({
              uid: params.uid,
              prefs,
              force: Boolean(params.forceReplayMissed || wasPausedOffline),
            });
          }
          return {
            permission,
            pushSubscribed: true,
            pushStatus: 'active_synced' as PushSubscriptionStatus,
          };
        }
      }

      const syncRes = await ensureActivePushSubscription({
        ...params,
        preferences: prefs,
      });

      if (syncRes.ok) {
        const refreshedReg = await getActiveRootServiceWorkerRegistration().catch(() => null);
        const refreshedSub = refreshedReg?.pushManager
          ? await refreshedReg.pushManager.getSubscription().catch(() => null)
          : null;
        const confirmedEndpoint = refreshedSub?.endpoint || browserEndpoint;
        if (confirmedEndpoint) {
          writeCompletedSyncSignature(params.uid, {
            sig: buildPushSyncSignature(params.uid, prefs, confirmedEndpoint),
            endpoint: confirmedEndpoint,
            syncedAt: Date.now(),
          });
        }
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('classhub_pwa_prefs_changed', {
              detail: { uid: params.uid, prefs, pushSubscribed: true },
            })
          );
        }
        if (
          params.replayMissedOnSync !== false &&
          (params.forceReplayMissed || wasPausedOffline || (typeof navigator !== 'undefined' && navigator.onLine === true))
        ) {
          void replayMissedOfflineNotifications({
            uid: params.uid,
            prefs,
            force: Boolean(params.forceReplayMissed || wasPausedOffline),
          });
        }
      } else if (syncRes.status === 'offline_paused') {
        pendingReconnectSyncUids.add(params.uid);
      }

      return {
        permission,
        pushSubscribed: syncRes.ok,
        pushStatus: syncRes.status,
        error: syncRes.status === 'offline_paused' ? undefined : syncRes.error,
        errorCode: syncRes.status === 'offline_paused' ? undefined : syncRes.errorCode,
        httpStatus: syncRes.httpStatus,
        retryAfterSeconds: syncRes.retryAfterSeconds,
      };
    } finally {
      inflightSyncCalls.delete(inflightKey);
    }
  })();

  inflightSyncCalls.set(inflightKey, syncPromise);
  return syncPromise;
}

/**
 * Sends a safe self-only OS push test to the currently signed-in user's registered device(s)
 * via POST /api/push/test-self. Never sends raw endpoints, keys, or arbitrary target UIDs.
 */
export async function sendSelfTestPushNotification(): Promise<SelfTestPushResult> {
  const defaultNote =
    'Push accepted by browser push service (OS delivery depends on device connectivity and browser/OS notification settings).';

  if (!isPushMessagingSupported()) {
    return {
      success: false,
      status: 'delivery_failed',
      targetScope: 'current_device',
      subscriptionExists: false,
      matchedDeviceCount: 0,
      vapidConfigured: false,
      pushAttempted: false,
      pushAcceptedByService: 0,
      pushFailed: 0,
      pushRemoved: 0,
      failureReason: 'This browser does not support Web Push notifications.',
      deliveryNote: defaultNote,
    };
  }

  if (isPushDeviceOffline()) {
    return {
      success: false,
      status: 'delivery_failed',
      targetScope: 'current_device',
      subscriptionExists: false,
      matchedDeviceCount: 0,
      vapidConfigured: false,
      pushAttempted: false,
      pushAcceptedByService: 0,
      pushFailed: 0,
      pushRemoved: 0,
      failureReason: 'You are currently offline. Notification sync and test pushes resume automatically when internet returns.',
      deliveryNote: defaultNote,
    };
  }

  const permission = getBrowserNotificationPermission();
  if (permission !== 'granted') {
    return {
      success: false,
      status: 'permission_not_granted',
      targetScope: 'current_device',
      subscriptionExists: false,
      matchedDeviceCount: 0,
      vapidConfigured: false,
      pushAttempted: false,
      pushAcceptedByService: 0,
      pushFailed: 0,
      pushRemoved: 0,
      failureReason:
        permission === 'denied'
          ? 'Site notification permission is blocked in browser settings.'
          : 'Notification permission has not been granted yet.',
      deliveryNote: defaultNote,
    };
  }

  const registration = await getActiveRootServiceWorkerRegistration();
  const subscription = registration?.pushManager
    ? await registration.pushManager.getSubscription().catch(() => null)
    : null;

  if (!subscription?.endpoint) {
    return {
      success: false,
      status: 'no_subscription',
      targetScope: 'current_device',
      subscriptionExists: false,
      matchedDeviceCount: 0,
      vapidConfigured: false,
      pushAttempted: false,
      pushAcceptedByService: 0,
      pushFailed: 0,
      pushRemoved: 0,
      failureReason: 'No active browser push subscription exists on this device. Enable or sync notifications first.',
      deliveryNote: defaultNote,
    };
  }

  const tokenRes = await resolveCallerIdToken({ forceRefresh: false });
  if (!tokenRes.ok) {
    return {
      success: false,
      status: 'delivery_failed',
      targetScope: 'current_device',
      subscriptionExists: false,
      matchedDeviceCount: 0,
      vapidConfigured: false,
      pushAttempted: false,
      pushAcceptedByService: 0,
      pushFailed: 0,
      pushRemoved: 0,
      failureReason: tokenRes.error,
      deliveryNote: defaultNote,
    };
  }

  try {
    const deviceKeyHash = await computeOpaqueDeviceKeyHash(subscription.endpoint);
    const bodyStr = JSON.stringify(deviceKeyHash ? { deviceKeyHash } : {});
    let res = await fetchWithTimeout('/api/push/test-self', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenRes.token}`,
        Accept: 'application/json',
      },
      body: bodyStr,
      cache: 'no-store',
    });

    if (res.status === 401) {
      const refreshed = await resolveCallerIdToken({ forceRefresh: true });
      if (refreshed.ok) {
        res = await fetchWithTimeout('/api/push/test-self', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${refreshed.token}`,
            Accept: 'application/json',
          },
          body: bodyStr,
          cache: 'no-store',
        });
      }
    }

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        success: false,
        status: data?.status === 'no_subscription' ? 'no_subscription' : 'delivery_failed',
        targetScope: data?.targetScope === 'current_device' ? 'current_device' : 'all_user_devices',
        subscriptionExists: Boolean(data?.subscriptionExists),
        matchedDeviceCount: Number(data?.matchedDeviceCount || 0),
        vapidConfigured: Boolean(data?.vapidConfigured),
        pushAttempted: Boolean(data?.pushAttempted),
        pushAcceptedByService: Number(data?.pushAcceptedByService || 0),
        pushFailed: Number(data?.pushFailed || 0),
        pushRemoved: Number(data?.pushRemoved || 0),
        failureReason:
          (data && typeof data.failureReason === 'string' && data.failureReason) ||
          (data && typeof data.error === 'string' && data.error) ||
          `Test push request failed (HTTP ${res.status}).`,
        deliveryNote: (data && typeof data.deliveryNote === 'string' && data.deliveryNote) || defaultNote,
      };
    }

    return {
      success: Boolean(data?.success),
      status:
        data?.status === 'accepted_by_push_service' ||
        data?.status === 'no_subscription' ||
        data?.status === 'permission_not_granted' ||
        data?.status === 'delivery_failed'
          ? data.status
          : 'delivery_failed',
      targetScope: data?.targetScope === 'current_device' ? 'current_device' : 'all_user_devices',
      subscriptionExists: Boolean(data?.subscriptionExists),
      matchedDeviceCount: Number(data?.matchedDeviceCount || 0),
      vapidConfigured: Boolean(data?.vapidConfigured),
      pushAttempted: Boolean(data?.pushAttempted),
      pushAcceptedByService: Number(data?.pushAcceptedByService || 0),
      pushFailed: Number(data?.pushFailed || 0),
      pushRemoved: Number(data?.pushRemoved || 0),
      failureReason: typeof data?.failureReason === 'string' ? data.failureReason : null,
      deliveryNote: (data && typeof data.deliveryNote === 'string' && data.deliveryNote) || defaultNote,
    };
  } catch {
    return {
      success: false,
      status: 'delivery_failed',
      targetScope: 'current_device',
      subscriptionExists: false,
      matchedDeviceCount: 0,
      vapidConfigured: false,
      pushAttempted: false,
      pushAcceptedByService: 0,
      pushFailed: 0,
      pushRemoved: 0,
      failureReason: 'Unable to reach /api/push/test-self. Please check your internet connection.',
      deliveryNote: defaultNote,
    };
  }
}

// End just this browser's subscription. Other devices keep their preferences.
export async function disconnectPushOnLogout(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
  const user = auth?.currentUser;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager?.getSubscription();
  if (!subscription || auth?.currentUser !== user) return;
  const endpoint = subscription.endpoint;
  const token = user?.getIdToken().catch(() => null);
  await subscription.unsubscribe();
  const value = await token;
  if (value) {
    void fetchWithTimeout('/api/push/unsubscribe', {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + value },
      body: JSON.stringify({ endpoint }),
    }, 5000).catch(() => {});
  }
}

export async function disablePwaDeviceNotifications(
  uid: string | undefined,
  currentPrefs: PwaNotificationPreferences
): Promise<{ success: boolean }> {
  clearCompletedSyncSignatures(uid);
  const updated = { ...normalizePwaNotificationPreferences(currentPrefs), enabled: false };
  await savePwaNotificationPreferences(uid, updated);

  if (typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window) {
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        const endpoint = subscription.endpoint;
        await subscription.unsubscribe().catch(() => {});
        const token = await getCallerIdToken();
        if (token) {
          await fetch('/api/push/unsubscribe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ endpoint }),
          }).catch(() => {});
        }
      }
    } catch {
      // ignore SW unsubscribe errors
    }
  }

  return { success: true };
}

function getNotifiedEventIds(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(NOTIFIED_EVENTS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function rememberNotifiedEventId(eventKey: string): void {
  if (typeof window === 'undefined') return;
  try {
    const existing = getNotifiedEventIds().filter((id) => id !== eventKey);
    existing.push(eventKey);
    const trimmed = existing.slice(-MAX_STORED_EVENT_IDS);
    localStorage.setItem(NOTIFIED_EVENTS_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore storage errors
  }
}

/**
 * Displays a real OS/PWA notification via the registered Service Worker
 * when a live portal update arrives and the user has granted permission & enabled that category.
 */
export async function dispatchClientAppNotification(params: {
  uid?: string;
  eventId: string;
  category: PwaNotificationCategory;
  title: string;
  body: string;
  url?: string;
  prefs?: PwaNotificationPreferences;
}): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (Notification.permission !== 'granted') return false;

  const prefs = params.prefs || readLocalPwaNotificationPrefs(params.uid);
  if (!isCategoryEnabledForPwa(prefs, params.category)) return false;

  const dedupeKey = `${params.uid || 'u'}:${params.category}:${params.eventId}`;
  const seen = getNotifiedEventIds();
  if (seen.includes(dedupeKey)) return false;
  rememberNotifiedEventId(dedupeKey);

  const notificationOptions: NotificationOptions = {
    body: params.body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-badge-96x96.png',
    tag: dedupeKey,
    data: {
      url: params.url || '/home',
      category: params.category,
      eventId: params.eventId,
    },
  };

  try {
    if ('serviceWorker' in navigator) {
      const registration = await getActiveRootServiceWorkerRegistration();
      if (registration && typeof registration.showNotification === 'function') {
        await registration.showNotification(params.title, notificationOptions);
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function queryServiceWorkerPushIds(
  registration: ServiceWorkerRegistration | null,
  type: 'GET_SEEN_PUSH_EVENT_IDS' | 'MARK_SEEN_PUSH_EVENT_IDS',
  payload?: Record<string, any>
): Promise<string[]> {
  try {
    const worker = registration?.active || (typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : null);
    if (!worker || typeof worker.postMessage !== 'function' || typeof MessageChannel === 'undefined') {
      return [];
    }
    return await new Promise<string[]>((resolve) => {
      let settled = false;
      const done = (ids: string[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ids);
      };
      const timer = setTimeout(() => done([]), 1200);
      try {
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => {
          const data = event?.data;
          if (data?.ok && Array.isArray(data.data)) {
            done(data.data.map(String));
          } else {
            done([]);
          }
        };
        worker.postMessage({ type, ...(payload ? { payload } : {}) }, [channel.port2]);
      } catch {
        done([]);
      }
    });
  } catch {
    return [];
  }
}

/**
 * Fetches unread notifications from the last 24 hours on reconnect / online boot
 * and delivers any alerts that were missed while offline as real OS notifications.
 */
export async function replayMissedOfflineNotifications(params: {
  uid: string;
  prefs?: PwaNotificationPreferences;
  force?: boolean;
}): Promise<MissedNotificationsReplayResult> {
  const empty: MissedNotificationsReplayResult = {
    fetched: 0,
    displayed: 0,
    skippedSeen: 0,
    skippedDisabled: 0,
  };
  if (!params.uid || typeof window === 'undefined' || !('Notification' in window)) {
    return empty;
  }
  if (Notification.permission !== 'granted') {
    return empty;
  }
  if (isPushDeviceOffline()) {
    return { ...empty, offline: true };
  }

  const inflight = inflightReplays.get(params.uid);
  if (inflight) {
    return inflight;
  }

  const lastAt = lastReplayCompletedAt.get(params.uid) || 0;
  if (!params.force && lastAt > 0 && Date.now() - lastAt < REPLAY_THROTTLE_MS) {
    return empty;
  }

  const runPromise = (async (): Promise<MissedNotificationsReplayResult> => {
    try {
      const prefs = params.prefs || (await loadPwaNotificationPreferences(params.uid));
      if (!prefs.enabled) {
        return empty;
      }

      let tokenRes = await resolveCallerIdToken({ forceRefresh: false });
      if (!tokenRes.ok) {
        return empty;
      }

      let res = await fetchWithTimeout('/api/notifications/missed-unread', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${tokenRes.token}`,
          Accept: 'application/json',
        },
        cache: 'no-store',
      });

      if (res.status === 401) {
        const refreshed = await resolveCallerIdToken({ forceRefresh: true });
        if (!refreshed.ok) {
          return empty;
        }
        tokenRes = refreshed;
        res = await fetchWithTimeout('/api/notifications/missed-unread', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${refreshed.token}`,
            Accept: 'application/json',
          },
          cache: 'no-store',
        });
      }

      if (!res.ok) {
        return empty;
      }

      const data = await res.json().catch(() => null);
      const list = Array.isArray(data?.notifications) ? data.notifications : [];
      if (list.length === 0) {
        lastReplayCompletedAt.set(params.uid, Date.now());
        return empty;
      }

      const registration = await getActiveRootServiceWorkerRegistration().catch(() => null);
      if (!registration || typeof registration.showNotification !== 'function') {
        return { ...empty, fetched: list.length };
      }

      const swSeenIds = await queryServiceWorkerPushIds(registration, 'GET_SEEN_PUSH_EVENT_IDS');
      const localSeenIds = getNotifiedEventIds();
      const seenSet = new Set<string>([...swSeenIds, ...localSeenIds]);

      let displayed = 0;
      let skippedSeen = 0;
      let skippedDisabled = 0;
      const newlyShownIds: string[] = [];

      for (const item of list) {
        const notificationId = String(item?.notificationId || '').trim();
        const eventId = String(item?.eventId || notificationId).trim();
        const category = String(item?.category || 'scheduleReminders') as PwaNotificationCategory;
        const title = String(item?.title || 'AWKUM ClassHub').trim();
        const body = String(item?.body || 'You have a new class update.').trim();
        const url = String(item?.url || '/home').trim() || '/home';
        if (!notificationId && !eventId) continue;

        if (!isCategoryEnabledForPwa(prefs, category)) {
          skippedDisabled += 1;
          continue;
        }

        const dedupeKey = `${params.uid}:${category}:${eventId}`;
        const docDedupeKey = notificationId ? `${params.uid}:${category}:${notificationId}` : dedupeKey;
        if (
          seenSet.has(eventId) ||
          seenSet.has(notificationId) ||
          seenSet.has(dedupeKey) ||
          seenSet.has(docDedupeKey)
        ) {
          skippedSeen += 1;
          continue;
        }

        try {
          await registration.showNotification(title, {
            body,
            icon: '/pwa-192x192.png',
            badge: '/pwa-badge-96x96.png',
            tag: eventId || notificationId,
            data: {
              url,
              category,
              eventId,
              notificationId,
              replayedFromOffline: true,
            },
          });
          displayed += 1;
          seenSet.add(eventId);
          seenSet.add(dedupeKey);
          rememberNotifiedEventId(dedupeKey);
          newlyShownIds.push(eventId);
          if (notificationId && notificationId !== eventId) {
            seenSet.add(notificationId);
            seenSet.add(docDedupeKey);
            rememberNotifiedEventId(docDedupeKey);
            newlyShownIds.push(notificationId);
          }
        } catch {
          // Non-fatal individual notification show failure
        }
      }

      if (newlyShownIds.length > 0) {
        await queryServiceWorkerPushIds(registration, 'MARK_SEEN_PUSH_EVENT_IDS', {
          eventIds: newlyShownIds,
        });
      }

      lastReplayCompletedAt.set(params.uid, Date.now());
      return {
        fetched: list.length,
        displayed,
        skippedSeen,
        skippedDisabled,
      };
    } catch {
      return isPushDeviceOffline() ? { ...empty, offline: true } : empty;
    } finally {
      inflightReplays.delete(params.uid);
    }
  })();

  inflightReplays.set(params.uid, runPromise);
  return runPromise;
}

export async function triggerServerPushBroadcast(payload: {
  category: PwaNotificationCategory;
  title: string;
  body: string;
  url?: string;
  eventId: string;
  audienceRoles?: Array<'student' | 'cr' | 'gr' | 'teacher' | 'all'>;
  targetGender?: BroadcastGenderTarget;
  classId?: string | null;
  sectionId?: string | null;
  targetClass?: string | null;
  subjectId?: string | null;
  recipientUids?: string[];
}): Promise<void> {
  try {
    const token = await getCallerIdToken();
    if (!token) return;
    await fetch('/api/push/dispatch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-blocking best-effort dispatch
  }
}

/**
 * Triggers a unified server broadcast that writes persistent in-app `notifications`
 * documents for matching section/personal recipients AND dispatches Web Push.
 */
export async function triggerUnifiedNotificationBroadcast(payload: {
  category: PwaNotificationCategory;
  eventType: string;
  title: string;
  body: string;
  url?: string;
  eventId: string;
  audienceRoles?: Array<'student' | 'cr' | 'gr' | 'teacher' | 'all'>;
  targetGender?: BroadcastGenderTarget;
  classId?: string | null;
  sectionId?: string | null;
  targetClass?: string | null;
  subjectId?: string | null;
  subjectName?: string | null;
  subjectCode?: string | null;
  recipientUids?: string[];
  actionTab?: string;
}): Promise<void> {
  try {
    const token = await getCallerIdToken();
    if (!token) return;
    const res = await fetch('/api/notifications/broadcast-event', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => null);
      console.warn(
        `[PWA Push] Broadcast dispatch rejected (HTTP ${res.status}, code=${String(errJson?.code || 'UNKNOWN')}, eventType=${payload.eventType}).`
      );
    }
  } catch {
    // Non-blocking best-effort dispatch
  }
}

/**
 * Mirrors a published section schedule onto the server notification config store
 * so the 7:00 AM PKT morning summary and 30m first-class reminder run automatically.
 */
const pendingScheduleSync = new Map<string, Promise<void>>();
export async function triggerSectionScheduleSync(schedule: {
  id?: string;
  classId: string;
  semester?: string;
  startDate?: string;
  endDate?: string;
  items: any[];
  status?: string;
} | { classId: string; exceptionDate: string }): Promise<void> {
  if (!schedule.classId || typeof window === 'undefined') return;
  const uid = auth?.currentUser?.uid;
  const key = uid + '/' + schedule.classId;
  const body = JSON.stringify('exceptionDate' in schedule
    ? { schedule: { classId: schedule.classId }, exceptionDate: schedule.exceptionDate }
    : { schedule });
  // Serialize per section so an older retry cannot overwrite a newer publish.
  const task = (pendingScheduleSync.get(key) || Promise.resolve()).then(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (uid !== auth?.currentUser?.uid) return;
      try {
        const token = await getCallerIdToken(attempt > 0);
        if (!token) break;
        const response = await fetchWithTimeout('/api/notifications/sync-schedule', {
          method: 'POST', body,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        }, 20000);
        if (response.ok && (await response.json()).success === true) return;
        if ([400, 403, 404].includes(response.status)) break;
      } catch { /* A cold start or network failure can be retried. */ }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
    }
    if (uid === auth?.currentUser?.uid) window.dispatchEvent(
      new CustomEvent('awkum:schedule-sync-failed', { detail: schedule.classId })
    );
  });
  pendingScheduleSync.set(key, task);
  try { await task; } finally {
    if (pendingScheduleSync.get(key) === task) pendingScheduleSync.delete(key);
  }
}

export interface StudentScheduleSyncResult {
  success: boolean;
  dateString?: string;
  hasClassesToday?: boolean;
  activeCount?: number;
  morningStatus?: 'not_due' | 'sent' | 'no_classes' | 'already_sent';
  pre30Status?: 'not_due' | 'sent' | 'no_classes' | 'already_sent';
  pre30TriggerTime12h?: string | null;
  firstClassSummary?: {
    subjectName: string;
    subjectCode?: string;
    startTime: string;
    room?: string;
    teacherName?: string;
  } | null;
}

/**
 * Evaluates today's PKT schedule alert windows for the authenticated Student/CR/GR
 * and writes deterministic morning / T-30m notifications if due.
 */
export async function syncStudentScheduleAlerts(params?: {
  classId?: string | null;
  sectionId?: string | null;
}): Promise<StudentScheduleSyncResult | null> {
  try {
    const token = await getCallerIdToken();
    if (!token) return null;
    const res = await fetch('/api/notifications/student-sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        classId: params?.classId || null,
        sectionId: params?.sectionId || null,
      }),
    });
    if (!res.ok) return null;
    return (await res.json()) as StudentScheduleSyncResult;
  } catch {
    return null;
  }
}

export interface TeacherScheduleSyncResult {
  success: boolean;
  dateString?: string;
  hasClassesToday?: boolean;
  activeCount?: number;
  morningStatus?: 'not_due' | 'sent' | 'no_classes' | 'already_sent';
  pre30TriggeredCount?: number;
  pre30AlreadySentCount?: number;
  classes?: Array<{
    entryId: string;
    subjectName: string;
    subjectCode?: string;
    sectionLabel: string;
    startTime: string;
    endTime: string;
    room: string;
    pre30TriggerTime12h: string;
  }>;
}

/**
 * Evaluates today's PKT teaching schedule windows for the authenticated Teacher
 * (7:00 AM morning summary + 30-min pre-class alerts for EVERY active class).
 */
export async function syncTeacherScheduleAlerts(): Promise<TeacherScheduleSyncResult | null> {
  try {
    const token = await getCallerIdToken();
    if (!token) return null;
    const res = await fetch('/api/notifications/teacher-sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });
    if (!res.ok) return null;
    return (await res.json()) as TeacherScheduleSyncResult;
  } catch {
    return null;
  }
}

export interface NotifyTeacherForClassParams {
  assignedClass: string;
  sectionId?: string | null;
  representativeMode?: 'cr' | 'gr';
  entryId?: string | null;
  subjectId?: string | null;
  subjectName: string;
  subjectCode?: string | null;
  displayTime?: string | null;
  startTime?: string | null;
  room?: string | null;
  teacherUid?: string | null;
  teacherEmail?: string | null;
  teacherName?: string | null;
}

export interface NotifyTeacherForClassResult {
  success: boolean;
  code?: string;
  error?: string;
  cooldownActive?: boolean;
  retryAfterSeconds?: number;
  nextAllowedAt?: string;
  notificationId?: string;
  alertId?: string;
  teacherUid?: string;
  teacherName?: string;
  teacherEmail?: string;
  senderRole?: 'cr' | 'gr';
  senderName?: string;
  subjectName?: string;
  assignedClass?: string;
  displayTime?: string;
  room?: string;
  sentAt?: string;
  inAppSent?: number;
  pushSent?: number;
  pushConfigured?: boolean;
}

/**
 * One-click instant CR / GR "Notify Teacher" dispatch through the server-authoritative
 * endpoint with RBAC validation, real teacher UID/email resolution, and 5-minute cooldown.
 */
export async function notifyTeacherForClass(
  params: NotifyTeacherForClassParams
): Promise<NotifyTeacherForClassResult> {
  try {
    const token = await getCallerIdToken();
    if (!token) {
      return {
        success: false,
        code: 'UNAUTHENTICATED',
        error: 'Your session expired. Please sign in again.',
      };
    }

    const res = await fetch('/api/notifications/notify-teacher', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(params),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        success: false,
        code: data?.code,
        error: data?.error || `Failed to notify teacher (${res.status})`,
        cooldownActive: res.status === 429 || data?.code === 'COOLDOWN_ACTIVE',
        retryAfterSeconds: Number(data?.retryAfterSeconds || 0) || undefined,
        nextAllowedAt: data?.nextAllowedAt,
      };
    }

    return {
      success: true,
      ...data,
    } as NotifyTeacherForClassResult;
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unable to reach notification service right now.',
    };
  }
}

export interface AdminSchedulerDiagnosticsResult {
  success: boolean;
  error?: string;
  code?: string;
  dateString: string;
  karachiTime: string;
  karachiTime12h: string;
  schedulerMode: string;
  schedulerAuthMode: string;
  schedulerAuthConfigured: boolean;
  cronSecretConfigured: boolean;
  vapidConfigured: boolean;
  hasAdminDb: boolean;
  lastSuccessfulSchedulerTickAt: string | null;
  lastSchedulerTickStatus: 'idle' | 'ok' | 'partial_backlog' | 'error' | string;
  pendingSchedulerWorkCount: number;
  lastSchedulerProcessingDurationMs: number | null;
  lastError: {
    stage: string | null;
    code: string | null;
    correlationId: string | null;
  } | null;
  todayCounts: {
    morningNotificationsProcessed: number;
    pre30RemindersProcessed: number;
    combinedNotificationsProcessed: number;
    failedDeliveriesCount: number;
    failedJobsCount: number;
  };
  publishedSectionsCount: number;
  upcomingReminders: Array<{
    classId: string;
    reminderType: 'morning_summary' | 'pre_30m_first_class';
    triggerTime12h: string;
    triggerMinutes: number;
    status: 'due_now' | 'upcoming';
    subjectName: string;
    subjectCode: string;
    classStartTime12h: string;
  }>;
}

export interface AdminSchedulerSimulationSectionResult {
  classId: string;
  classKey: string;
  scheduleStatus: 'published' | 'draft';
  hasClassesToday: boolean;
  activeCount: number;
  cancelledCount: number;
  suppressedByCalendar: boolean;
  calendarReason: string | null;
  calendarMessage: string | null;
  firstValidClass: {
    entryId: string;
    subjectName: string;
    subjectCode: string;
    startTime: string;
    startTime12h: string;
    endTime: string;
    room: string;
  } | null;
  calculatedPre30Time12h: string | null;
  morningWindowActive: boolean;
  pre30WindowActive: boolean;
  combinedWindowActive: boolean;
  morningLogStatus: string;
  pre30LogStatus: string;
  combinedLogStatus: string;
  eligibleRecipientCount: number;
  subscribedDeviceCount: number;
  decision: 'would_dispatch' | 'skipped';
  dueJobTypes: string[];
  skipReason: string | null;
}

export interface AdminSchedulerSimulationResult {
  success: boolean;
  error?: string;
  code?: string;
  dryRun: boolean;
  sideEffectsExecuted: boolean;
  simulatedIso: string;
  simulatedDateString: string;
  simulatedKarachiTime: string;
  simulatedKarachiTime12h: string;
  weekday: string;
  summary: {
    totalSectionsEvaluated: number;
    publishedSectionsCount: number;
    draftSectionsCount: number;
    sectionsDueNowCount: number;
    sectionsSkippedCount: number;
    totalEligibleRecipientsAcrossDueSections: number;
    totalSubscribedDevicesAcrossDueSections: number;
    teachersWithClassesToday: number;
    teachersDueNowCount: number;
  };
  sections: AdminSchedulerSimulationSectionResult[];
}

export async function fetchAdminSchedulerDiagnostics(): Promise<AdminSchedulerDiagnosticsResult> {
  try {
    const token = await getCallerIdToken();
    if (!token) {
      return {
        success: false,
        code: 'UNAUTHENTICATED',
        error: 'Session expired. Please sign in as Master Admin.',
      } as AdminSchedulerDiagnosticsResult;
    }

    const res = await fetch('/api/notifications/scheduler/diagnostics', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        success: false,
        code: data?.code,
        error: data?.error || `Failed to load scheduler diagnostics (${res.status})`,
      } as AdminSchedulerDiagnosticsResult;
    }
    return data as AdminSchedulerDiagnosticsResult;
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unable to reach scheduler diagnostics endpoint.',
    } as AdminSchedulerDiagnosticsResult;
  }
}

export async function runAdminSchedulerSimulation(params?: {
  date?: string;
  time?: string;
  simulatedNowIso?: string;
  sectionKey?: string;
}): Promise<AdminSchedulerSimulationResult> {
  try {
    const token = await getCallerIdToken();
    if (!token) {
      return {
        success: false,
        code: 'UNAUTHENTICATED',
        error: 'Session expired. Please sign in as Master Admin.',
      } as AdminSchedulerSimulationResult;
    }

    const res = await fetch('/api/notifications/scheduler/simulate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(params || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        success: false,
        code: data?.code,
        error: data?.error || `Scheduler simulation failed (${res.status})`,
      } as AdminSchedulerSimulationResult;
    }
    return data as AdminSchedulerSimulationResult;
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unable to reach scheduler simulation endpoint.',
    } as AdminSchedulerSimulationResult;
  }
}


export async function checkTeachingConflicts(schedule: unknown): Promise<{ conflicts: string[]; guards: {id: string; version: string | null}[] } | null> {
  try {
    const token = await getCallerIdToken(false);
    if (!token) return null;
    const response = await fetchWithTimeout('/api/notifications/sync-schedule', {
      method: 'POST', body: JSON.stringify({ schedule, checkConflicts: true }),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    }, 6000);
    const result = response.ok ? await response.json() : null;
    return Array.isArray(result?.conflicts) && (result.conflicts.length || Array.isArray(result.guards)) ? result : null;
  } catch { return null; }
}
