import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import { getAuth, Auth } from 'firebase/auth';
import {
  initializeFirestore,
  getFirestore,
  Firestore,
  memoryLocalCache,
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

// Suppress transient 10s backend unreachable connection warnings from filling console
try {
  setLogLevel('error');
} catch {}

let app: FirebaseApp;
let auth: Auth;
let db: Firestore;

try {
  app = getApps().length === 0 ? initializeApp(FIREBASE_CONFIG) : getApp();
  auth = getAuth(app);

  const isBrowser = typeof window !== 'undefined';

  try {
    db = initializeFirestore(app, {
      ...(isBrowser ? { experimentalForceLongPolling: true } : {}),
      ignoreUndefinedProperties: true,
      localCache: memoryLocalCache(),
    });
  } catch (initErr: any) {
    db = getFirestore(app);
  }
} catch (err) {
  console.info('[Firebase] Notice initializing Firebase services:', err);
  app = getApps()[0] || initializeApp(FIREBASE_CONFIG);
  auth = getAuth(app);
  db = getFirestore(app);
}

export { app, auth, db };
export const isFirebaseConfigured = true;
