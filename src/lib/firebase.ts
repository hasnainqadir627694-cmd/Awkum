import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import { getAuth, Auth } from 'firebase/auth';
import {
  initializeFirestore,
  getFirestore,
  Firestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  persistentSingleTabManager,
  setLogLevel,
} from 'firebase/firestore';
import { FIREBASE_CONFIG } from './firebaseConfig';

export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  messagingSenderId?: string;
  appId: string;
  measurementId?: string;
}

export const getActiveFirebaseConfig = (): FirebaseWebConfig => {
  return FIREBASE_CONFIG;
};

export type FirestoreCacheMode = 'persistent_multi_tab' | 'persistent_single_tab' | 'memory';

export interface FirestoreInitResult {
  db: Firestore;
  cacheMode: FirestoreCacheMode;
}

/**
 * Initializes Firestore with multi-tab IndexedDB persistence in browser environments
 * so repeat launches across all 4 portals read cached snapshots instantaneously instead
 * of re-fetching every collection from scratch. Falls back gracefully to single-tab
 * persistence or memory cache in restricted iframes / private browsing / Node tests.
 */
export function initializeAppFirestore(
  firebaseApp: FirebaseApp,
  options?: {
    isBrowser?: boolean;
    initializeFn?: typeof initializeFirestore;
    getExistingFn?: typeof getFirestore;
  }
): FirestoreInitResult {
  const isBrowser =
    options?.isBrowser !== undefined ? options.isBrowser : typeof window !== 'undefined';
  const initFn = options?.initializeFn || initializeFirestore;
  const getExisting = options?.getExistingFn || getFirestore;

  if (isBrowser) {
    // Tier 1: Multi-tab IndexedDB persistent cache + auto-detect fast WebSockets/long-polling
    try {
      const dbInstance = initFn(firebaseApp, {
        experimentalAutoDetectLongPolling: true,
        ignoreUndefinedProperties: true,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      });
      return { db: dbInstance, cacheMode: 'persistent_multi_tab' };
    } catch {
      // Fall through to single-tab IndexedDB persistence
    }

    // Tier 2: Single-tab IndexedDB persistent cache (e.g. environments without SharedWorker/BroadcastChannel)
    try {
      const dbInstance = initFn(firebaseApp, {
        experimentalAutoDetectLongPolling: true,
        ignoreUndefinedProperties: true,
        localCache: persistentLocalCache({
          tabManager: persistentSingleTabManager({ forceOwnership: false }),
        }),
      });
      return { db: dbInstance, cacheMode: 'persistent_single_tab' };
    } catch {
      // Fall through to memory cache
    }
  }

  // Tier 3: Memory cache fallback (Node.js test runners or browsers blocking IndexedDB)
  try {
    const dbInstance = initFn(firebaseApp, {
      ...(isBrowser ? { experimentalAutoDetectLongPolling: true } : {}),
      ignoreUndefinedProperties: true,
      localCache: memoryLocalCache(),
    });
    return { db: dbInstance, cacheMode: 'memory' };
  } catch {
    return { db: getExisting(firebaseApp), cacheMode: 'memory' };
  }
}

// Suppress transient 10s backend unreachable connection warnings from filling console
try {
  setLogLevel('error');
} catch {}

let app: FirebaseApp;
let auth: Auth;
let db: Firestore;
let firestoreCacheMode: FirestoreCacheMode = 'memory';

try {
  app = getApps().length === 0 ? initializeApp(FIREBASE_CONFIG) : getApp();
  auth = getAuth(app);
  const initResult = initializeAppFirestore(app);
  db = initResult.db;
  firestoreCacheMode = initResult.cacheMode;
} catch (err) {
  console.info('[Firebase] Notice initializing Firebase services:', err);
  app = getApps()[0] || initializeApp(FIREBASE_CONFIG);
  auth = getAuth(app);
  db = getFirestore(app);
  firestoreCacheMode = 'memory';
}

const LAST_FIRESTORE_ACCOUNT_MARKER_KEY = 'awkum_last_firestore_account_scope';

export interface AccountSwitchCacheHygieneResult {
  switchedAccount: boolean;
  cacheMode: FirestoreCacheMode;
  persistentIndexedDbActive: boolean;
  /**
   * True when IndexedDB persistence is enabled AND a different user signed in on the same browser.
   * All in-memory shared channels & user-scoped local caches are cleared immediately; IndexedDB
   * documents remain isolated by UID/section-scoped queries, and full IndexedDB reset requires
   * terminating the Firestore client before re-initializing (e.g. via page reload).
   */
  requiresReloadForFullIndexedDbPurge: boolean;
}

/**
 * Computes a short, non-reversible local fingerprint of a UID so we can detect
 * cross-user account switches on shared Android devices without storing raw PII.
 */
function fingerprintScopeId(uid: string): string {
  let hash = 2166136261;
  for (let i = 0; i < uid.length; i++) {
    hash ^= uid.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `s_${(hash >>> 0).toString(36)}`;
}

/**
 * Evaluates and enforces multi-user cache hygiene when authentication state changes.
 * Prevents cross-user state bleed on shared Android/desktop browsers while keeping
 * the active Firestore client operational (avoiding destructive `terminate(db)` mid-session).
 */
export function evaluateAccountSwitchCacheHygiene(
  nextUid: string | null | undefined,
  options?: {
    cacheMode?: FirestoreCacheMode;
    storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  }
): AccountSwitchCacheHygieneResult {
  const effectiveCacheMode = options?.cacheMode ?? firestoreCacheMode;
  const persistentIndexedDbActive =
    effectiveCacheMode === 'persistent_multi_tab' || effectiveCacheMode === 'persistent_single_tab';
  const storage =
    options?.storage !== undefined
      ? options.storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;

  const cleanUid = nextUid ? String(nextUid).trim() : '';
  if (!cleanUid) {
    return {
      switchedAccount: false,
      cacheMode: effectiveCacheMode,
      persistentIndexedDbActive,
      requiresReloadForFullIndexedDbPurge: false,
    };
  }

  const nextMarker = fingerprintScopeId(cleanUid);
  let previousMarker: string | null = null;
  if (storage) {
    try {
      previousMarker = storage.getItem(LAST_FIRESTORE_ACCOUNT_MARKER_KEY);
      storage.setItem(LAST_FIRESTORE_ACCOUNT_MARKER_KEY, nextMarker);
    } catch {
      // Ignore restricted storage errors
    }
  }

  const switchedAccount = Boolean(previousMarker && previousMarker !== nextMarker);
  return {
    switchedAccount,
    cacheMode: effectiveCacheMode,
    persistentIndexedDbActive,
    requiresReloadForFullIndexedDbPurge: switchedAccount && persistentIndexedDbActive,
  };
}

export { app, auth, db, firestoreCacheMode };
export const isFirebaseConfigured = true;
