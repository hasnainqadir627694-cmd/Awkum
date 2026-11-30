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

export { app, auth, db, firestoreCacheMode };
export const isFirebaseConfigured = true;
