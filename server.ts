import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { Request, Response, NextFunction } from 'express';
import dotenv from 'dotenv';
import { v2 as cloudinary } from 'cloudinary';
import { initializeApp, getApps, applicationDefault, cert, App as FirebaseAdminApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldPath, getFirestore, Firestore as FirebaseAdminFirestore } from 'firebase-admin/firestore';
import {
  AvatarPortalContext,
  TeacherScopeSubject,
  buildProfileImageCloudinaryTarget,
  evaluateProfileImageVisibility,
  isTargetTeacherProfile,
  isValidProfileImagePublicIdForUid,
  normalizeClassKey,
  normalizeEmailKey,
} from './src/lib/profileImagePolicy';
import { AdminUser, ProfileImageMetadata } from './src/data/adminData';
import { FIREBASE_CONFIG } from './src/lib/firebaseConfig';
import {
  SystemResetDbAdapter,
  createSystemResetRouter,
} from './src/server/systemResetHandler';
import {
  FirestoreFieldFilter,
  FirestoreQueryOptions,
  TeacherInvitationDbAdapter,
  TeacherInvitationTxContext,
  createAdminSubjectAssignmentRouter,
  createTeacherInvitationRouter,
  createTeacherPortalRouter,
} from './src/server/teacherInvitationHandler';
import {
  AcademicDeletionDbAdapter,
  createAcademicDeletionRouter,
} from './src/server/academicDeletionHandler';
import {
  AcademicStructureDbAdapter,
  createAcademicStructureRouter,
} from './src/server/academicStructureHandler';
import {
  QuizDbAdapter,
  createQuizRouter,
} from './src/server/quizHandler';
import {
  SmartAttendanceDbAdapter,
  createSmartAttendanceRouter,
} from './src/server/smartAttendanceHandler';
import {
  ClassCancellationDbAdapter,
  ClassCancellationHandlerOptions,
  createClassCancellationRouter,
} from './src/server/classCancellationHandler';
import {
  PushDbAdapter,
  PushSendFn,
  createPushNotificationRouter,
  isPushVapidConfigured,
} from './src/server/pushNotificationHandler';
import { createScheduleNotificationController } from './src/server/scheduleNotificationHandler';
import { createAcademicCalendarRouter } from './src/server/academicCalendarHandler';
import {
  BrandingDocumentRecord,
  createPwaBrandingController,
  injectBrandingIntoHtml,
} from './src/server/pwaBrandingHandler';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ParsedFirebaseServiceAccount {
  projectId?: string;
  clientEmail: string;
  privateKey: string;
}

export type FirebaseServiceAccountEnvParseResult =
  | { configured: false }
  | { configured: true; ok: true; serviceAccount: ParsedFirebaseServiceAccount }
  | { configured: true; ok: false; error: string };

function isPlaceholderServiceAccountValue(val: string): boolean {
  const trimmed = String(val || '').trim();
  if (!trimmed) return true;
  const upper = trimmed.toUpperCase();
  return (
    upper.startsWith('REPLACE_WITH') ||
    upper.startsWith('YOUR_') ||
    upper.startsWith('MY_') ||
    upper === 'PLACEHOLDER' ||
    upper === 'CHANGEME'
  );
}

/**
 * Safely parses optional server-side Firebase Admin service account credentials from environment
 * variables (supports raw JSON or base64-encoded JSON in FIREBASE_SERVICE_ACCOUNT_JSON, or
 * FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY). Never returns or logs raw secret values on error.
 */
export function parseFirebaseServiceAccountFromEnv(
  env: NodeJS.ProcessEnv = process.env
): FirebaseServiceAccountEnvParseResult {
  const rawJson = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawJson && !isPlaceholderServiceAccountValue(rawJson)) {
    let candidateJson = rawJson;
    if (!candidateJson.startsWith('{')) {
      try {
        const decoded = Buffer.from(candidateJson, 'base64').toString('utf8').trim();
        if (decoded.startsWith('{')) {
          candidateJson = decoded;
        }
      } catch {
        // Fall through to JSON.parse validation error below
      }
    }

    try {
      const parsed = JSON.parse(candidateJson) as Record<string, unknown>;
      const clientEmail = String(parsed?.client_email || parsed?.clientEmail || '').trim();
      const rawKey = String(parsed?.private_key || parsed?.privateKey || '').trim();
      const privateKey = rawKey.replace(/\\n/g, '\n');
      const projectId = String(parsed?.project_id || parsed?.projectId || '').trim() || undefined;

      if (
        !clientEmail ||
        !clientEmail.includes('@') ||
        !privateKey.includes('BEGIN') ||
        !privateKey.includes('PRIVATE KEY')
      ) {
        return {
          configured: true,
          ok: false,
          error:
            'FIREBASE_SERVICE_ACCOUNT_JSON is missing a valid client_email or private_key field.',
        };
      }

      return {
        configured: true,
        ok: true,
        serviceAccount: { projectId, clientEmail, privateKey },
      };
    } catch {
      return {
        configured: true,
        ok: false,
        error: 'FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON or base64-encoded JSON.',
      };
    }
  }

  const clientEmail = String(env.FIREBASE_CLIENT_EMAIL || '').trim();
  const rawPrivateKey = String(env.FIREBASE_PRIVATE_KEY || '').trim();
  const hasEmail = Boolean(clientEmail) && !isPlaceholderServiceAccountValue(clientEmail);
  const hasKey = Boolean(rawPrivateKey) && !isPlaceholderServiceAccountValue(rawPrivateKey);
  if (hasEmail || hasKey) {
    const privateKey = rawPrivateKey.replace(/\\n/g, '\n');
    if (
      !hasEmail ||
      !hasKey ||
      !clientEmail.includes('@') ||
      !privateKey.includes('BEGIN') ||
      !privateKey.includes('PRIVATE KEY')
    ) {
      return {
        configured: true,
        ok: false,
        error: 'Both valid FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY are required together.',
      };
    }
    return {
      configured: true,
      ok: true,
      serviceAccount: {
        projectId: String(env.FIREBASE_PROJECT_ID || '').trim() || undefined,
        clientEmail,
        privateKey,
      },
    };
  }

  return { configured: false };
}

export interface FirebaseAdminRuntimeConfig {
  projectId: string;
  isCloudRun: boolean;
  isProduction: boolean;
  useAdminFirestore: boolean;
  credentialSource:
    | 'service_account_env'
    | 'cloud_run_adc'
    | 'service_account_file'
    | 'adc_opt_in'
    | 'rest_fallback';
  serviceAccountConfigError?: string | null;
}

export function isCloudRunEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    String(env.K_SERVICE || '').trim() ||
      String(env.K_REVISION || '').trim() ||
      String(env.CLOUD_RUN_JOB || '').trim()
  );
}

export function isProductionEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  if (nodeEnv === 'production') return true;
  if (nodeEnv === 'development' || nodeEnv === 'test') return false;
  return isCloudRunEnvironment(env);
}

export function resolveFirebaseAdminRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env
): FirebaseAdminRuntimeConfig {
  const inlineServiceAccount = parseFirebaseServiceAccountFromEnv(env);
  const serviceAccountProjectId =
    inlineServiceAccount.configured && inlineServiceAccount.ok
      ? inlineServiceAccount.serviceAccount.projectId
      : undefined;
  const projectId =
    String(
      env.FIREBASE_PROJECT_ID ||
        serviceAccountProjectId ||
        env.GOOGLE_CLOUD_PROJECT ||
        env.GCLOUD_PROJECT ||
        FIREBASE_CONFIG.projectId ||
        'awku-mardan'
    ).trim() || 'awku-mardan';
  const isCloudRun = isCloudRunEnvironment(env);
  const isProduction = isProductionEnvironment(env);
  const hasServiceAccountFile = Boolean(String(env.GOOGLE_APPLICATION_CREDENTIALS || '').trim());
  const explicitAdcOptIn = String(env.FIREBASE_USE_ADC || '').trim().toLowerCase() === 'true';

  if (inlineServiceAccount.configured) {
    if (inlineServiceAccount.ok) {
      return {
        projectId,
        isCloudRun,
        isProduction,
        useAdminFirestore: true,
        credentialSource: 'service_account_env',
        serviceAccountConfigError: null,
      };
    }
    return {
      projectId,
      isCloudRun,
      isProduction,
      useAdminFirestore: true,
      credentialSource: 'service_account_env',
      serviceAccountConfigError: inlineServiceAccount.error,
    };
  }

  // Production Cloud Run uses Application Default Credentials automatically without a JSON key file.
  // AI Studio preview sandboxes also set K_SERVICE alongside NODE_ENV=development, where the sandbox
  // metadata service account does not belong to the user's Firebase project; keep REST fallback there
  // unless GOOGLE_APPLICATION_CREDENTIALS, FIREBASE_SERVICE_ACCOUNT_JSON, or FIREBASE_USE_ADC=true is provided.
  if (isCloudRun && isProduction) {
    return {
      projectId,
      isCloudRun,
      isProduction,
      useAdminFirestore: true,
      credentialSource: hasServiceAccountFile ? 'service_account_file' : 'cloud_run_adc',
    };
  }
  if (hasServiceAccountFile) {
    return {
      projectId,
      isCloudRun,
      isProduction,
      useAdminFirestore: true,
      credentialSource: 'service_account_file',
    };
  }
  if (explicitAdcOptIn) {
    return {
      projectId,
      isCloudRun,
      isProduction,
      useAdminFirestore: true,
      credentialSource: 'adc_opt_in',
    };
  }
  return {
    projectId,
    isCloudRun,
    isProduction,
    useAdminFirestore: false,
    credentialSource: 'rest_fallback',
  };
}

/**
 * In-memory 60s background ticker is strictly disabled on Cloud Run and in production
 * so external cron-job.org remains the single scheduling authority across instances.
 */
export function shouldStartLocalBackgroundTicker(
  env: NodeJS.ProcessEnv = process.env,
  skipBackgroundScheduler?: boolean
): boolean {
  if (skipBackgroundScheduler) return false;
  if (isCloudRunEnvironment(env) || isProductionEnvironment(env)) return false;
  return Boolean(String(env.GOOGLE_APPLICATION_CREDENTIALS || '').trim());
}

const adminRuntimeConfig = resolveFirebaseAdminRuntimeConfig(process.env);
const PROJECT_ID = adminRuntimeConfig.projectId;

// Initialize Firebase Admin singleton once (supports Cloud Run ADC automatically, optional inline service account secret, and local REST fallback)
let adminApp: FirebaseAdminApp;
let adminDb: FirebaseAdminFirestore | null = null;
let adminInitError: string | null = null;

try {
  if (adminRuntimeConfig.serviceAccountConfigError) {
    throw new Error(adminRuntimeConfig.serviceAccountConfigError);
  }
  if (getApps().length > 0) {
    adminApp = getApps()[0];
  } else if (adminRuntimeConfig.credentialSource === 'service_account_env') {
    const parsedSa = parseFirebaseServiceAccountFromEnv(process.env);
    if (!parsedSa.configured || !parsedSa.ok) {
      throw new Error('Firebase Admin service account environment credential is invalid.');
    }
    adminApp = initializeApp({
      credential: cert({
        projectId: PROJECT_ID,
        clientEmail: parsedSa.serviceAccount.clientEmail,
        privateKey: parsedSa.serviceAccount.privateKey,
      }),
      projectId: PROJECT_ID,
    });
  } else if (adminRuntimeConfig.useAdminFirestore) {
    adminApp = initializeApp({
      credential: applicationDefault(),
      projectId: PROJECT_ID,
    });
  } else {
    adminApp = initializeApp({ projectId: PROJECT_ID });
  }

  if (adminRuntimeConfig.useAdminFirestore) {
    adminDb = getFirestore(adminApp);
    try {
      adminDb.settings({ ignoreUndefinedProperties: true });
    } catch {
      // Ignore if Firestore settings were already locked on an existing singleton app
    }
  }
} catch (err: any) {
  adminInitError = err?.message || 'Firebase Admin SDK initialization failed.';
  console.error(
    `[AWKUM ClassHub] Firebase Admin initialization error (${adminRuntimeConfig.credentialSource}): ${adminInitError}`
  );
  if (adminRuntimeConfig.isProduction) {
    // Never silently fall back to insecure/unauthenticated behavior in production
    adminDb = null;
    adminApp = getApps().length > 0 ? getApps()[0] : initializeApp({ projectId: PROJECT_ID });
  } else {
    adminApp = getApps().length > 0 ? getApps()[0] : initializeApp({ projectId: PROJECT_ID });
    adminDb = null;
  }
}

const adminAuth = getAuth(adminApp);

export interface CloudinaryServerConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  configured: boolean;
}

export function getCloudinaryServerConfig(): CloudinaryServerConfig {
  const cloudName = (
    process.env.CLOUDINARY_CLOUD_NAME ||
    process.env.VITE_CLOUDINARY_CLOUD_NAME ||
    'ehc1fewm'
  ).trim();
  const apiKey = (process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = (process.env.CLOUDINARY_API_SECRET || '').trim();
  return {
    cloudName,
    apiKey,
    apiSecret,
    configured: Boolean(cloudName && apiKey && apiSecret),
  };
}

function configureCloudinarySdk(cfg: CloudinaryServerConfig): void {
  if (!cfg.configured) return;
  cloudinary.config({
    cloud_name: cfg.cloudName,
    api_key: cfg.apiKey,
    api_secret: cfg.apiSecret,
    secure: true,
  });
}

function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export interface VerifiedCaller {
  uid: string;
  email: string;
  emailVerified?: boolean;
  authTime?: number;
  signInProvider?: string;
  idToken: string;
}

async function verifyCaller(req: Request): Promise<VerifiedCaller | null> {
  const idToken = extractBearerToken(req);
  if (!idToken) return null;
  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    return {
      uid: decoded.uid,
      email: (decoded.email || '').trim().toLowerCase(),
      emailVerified: decoded.email_verified === true,
      authTime: typeof decoded.auth_time === 'number' ? decoded.auth_time : undefined,
      signInProvider: decoded.firebase?.sign_in_provider || undefined,
      idToken,
    };
  } catch {
    return null;
  }
}

function decodeFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    const values = val.arrayValue?.values;
    return Array.isArray(values) ? values.map(decodeFirestoreValue) : [];
  }
  if ('mapValue' in val) {
    const fields = val.mapValue?.fields || {};
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return null;
}

function decodeFirestoreDoc(docJson: any): Record<string, any> | null {
  if (!docJson || !docJson.fields) return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(docJson.fields)) {
    out[k] = decodeFirestoreValue(v);
  }
  const nameParts = typeof docJson.name === 'string' ? docJson.name.split('/') : [];
  const docId = nameParts[nameParts.length - 1] || '';
  if (!out.id && docId) out.id = docId;
  return out;
}

function encodeFirestorePathSegments(pathStr: string): string {
  return pathStr
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

async function fetchFirestoreDocument(
  collectionName: string,
  docId: string,
  callerIdToken: string
): Promise<Record<string, any> | null> {
  if (!docId) return null;

  if (adminDb) {
    try {
      const snap = await adminDb.collection(collectionName).doc(docId).get();
      return snap.exists ? (snap.data() as Record<string, any>) : null;
    } catch (err: any) {
      if (!callerIdToken) {
        console.error(
          `[Firestore Admin] Read failed for ${collectionName}/${docId}:`,
          err?.message || 'Admin Firestore error'
        );
        return null;
      }
      // Fall back to caller-scoped Firestore REST API below when callerIdToken is present
    }
  }


  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      PROJECT_ID
    )}/databases/(default)/documents/${encodeFirestorePathSegments(collectionName)}/${encodeURIComponent(docId)}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${callerIdToken}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = await res.json();
    return decodeFirestoreDoc(json);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchUserProfileDoc(
  uid: string,
  email: string | undefined,
  callerIdToken: string
): Promise<Partial<AdminUser> | null> {
  const byUid = await fetchFirestoreDocument('users', uid, callerIdToken);
  if (byUid) {
    return { ...byUid, uid: (byUid.uid as string) || uid } as Partial<AdminUser>;
  }
  if (email) {
    const emailSlug = email.trim().toLowerCase().replace(/[@.]/g, '_');
    const byEmail = await fetchFirestoreDocument('users', emailSlug, callerIdToken);
    if (byEmail) {
      return { ...byEmail, uid: (byEmail.uid as string) || uid } as Partial<AdminUser>;
    }
  }
  return null;
}

async function fetchTeacherSubjectsForViewer(
  viewer: Partial<AdminUser>,
  callerIdToken: string
): Promise<TeacherScopeSubject[]> {
  const viewerUid = (viewer.uid || '').trim();
  const viewerEmail = normalizeEmailKey(viewer.email);
  const items: TeacherScopeSubject[] = [];

  if (adminDb) {
    try {
      const snap = await adminDb.collection('subjects').limit(200).get();
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        const subjStatus = String(d.status || '').toLowerCase();
        if (subjStatus === 'unassigned' || subjStatus === 'archived' || d.isArchived === true) {
          return;
        }
        const tUid = (d.teacherUid || '').trim();
        const tEmail = normalizeEmailKey(d.teacherEmail || d.assignedTeacherEmail);
        if ((viewerUid && tUid === viewerUid) || (viewerEmail && tEmail === viewerEmail)) {
          items.push({
            id: docSnap.id,
            name: d.name || null,
            code: d.code || null,
            assignedClass: d.assignedClass || null,
            teacherUid: d.teacherUid || null,
            teacherEmail: d.teacherEmail || d.assignedTeacherEmail || null,
            status: d.status || null,
          });
        }
      });
      return items;
    } catch {
      // Fallback to REST API
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      PROJECT_ID
    )}/databases/(default)/documents/subjects?pageSize=200`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${callerIdToken}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) return items;
    const json = await res.json();
    const docs = Array.isArray(json?.documents) ? json.documents : [];
    for (const rawDoc of docs) {
      const d = decodeFirestoreDoc(rawDoc);
      if (!d) continue;
      const subjStatus = String(d.status || '').toLowerCase();
      if (subjStatus === 'unassigned' || subjStatus === 'archived' || d.isArchived === true) {
        continue;
      }
      const tUid = (d.teacherUid || '').trim();
      const tEmail = normalizeEmailKey(d.teacherEmail || d.assignedTeacherEmail);
      if ((viewerUid && tUid === viewerUid) || (viewerEmail && tEmail === viewerEmail)) {
        items.push({
          id: String(d.id || ''),
          name: d.name || null,
          code: d.code || null,
          assignedClass: d.assignedClass || null,
          teacherUid: d.teacherUid || null,
          teacherEmail: d.teacherEmail || d.assignedTeacherEmail || null,
          status: d.status || null,
        });
      }
    }
  } catch {
    // Non-fatal; evaluateProfileImageVisibility handles fallback with assignedSubjects/assignedClasses
  } finally {
    clearTimeout(timer);
  }
  return items;
}

async function listFirestoreCollectionDocs(
  collectionName: string,
  callerIdToken: string,
  pageSize = 300
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  if (adminDb) {
    try {
      const snap = await adminDb.collection(collectionName).limit(pageSize).get();
      return snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> }));
    } catch {
      // Fall back to REST API
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      PROJECT_ID
    )}/databases/(default)/documents/${encodeURIComponent(collectionName)}?pageSize=${pageSize}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${callerIdToken}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const json = await res.json();
    const docs = Array.isArray(json?.documents) ? json.documents : [];
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    for (const rawDoc of docs) {
      const d = decodeFirestoreDoc(rawDoc);
      if (!d) continue;
      out.push({ id: String(d.id || ''), data: d });
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchStudentScopedSubjectsForViewer(
  viewer: Partial<AdminUser>,
  callerIdToken: string
): Promise<TeacherScopeSubject[]> {
  const viewerClassKey = normalizeClassKey(viewer.assignedClass);
  const [subjects, assignments, schedules] = await Promise.all([
    listFirestoreCollectionDocs('subjects', callerIdToken, 300),
    listFirestoreCollectionDocs('subjectTeacherAssignments', callerIdToken, 500),
    listFirestoreCollectionDocs('schedules', callerIdToken, 100),
  ]);

  const scoped: TeacherScopeSubject[] = [];

  for (const s of subjects) {
    const d = s.data;
    const status = String(d.status || '').toLowerCase();
    if (d.isArchived === true || status === 'archived' || status === 'unassigned') continue;
    scoped.push({
      id: s.id,
      name: d.name || null,
      code: d.code || null,
      assignedClass: d.assignedClass || null,
      teacherUid: d.teacherUid || null,
      teacherEmail: d.teacherEmail || d.assignedTeacherEmail || null,
      status: d.status || 'Assigned',
    });
  }

  for (const a of assignments) {
    const d = a.data;
    if (String(d.status || '').toLowerCase() !== 'active') continue;
    scoped.push({
      id: String(d.subjectId || a.id),
      name: d.subjectName || null,
      code: d.subjectCode || null,
      assignedClass: d.assignedClass || null,
      teacherUid: d.teacherUid || null,
      teacherEmail: d.teacherEmail || null,
      status: 'active',
    });
  }

  for (const sch of schedules) {
    const d = sch.data;
    const schClassKey = normalizeClassKey(d.classId || sch.id.replace(/^schedule_/, ''));
    if (viewerClassKey && schClassKey && schClassKey !== viewerClassKey && !schClassKey.includes(viewerClassKey) && !viewerClassKey.includes(schClassKey)) {
      continue;
    }
    const items = Array.isArray(d.items) ? d.items : [];
    for (const item of items) {
      if (!item || (!item.teacherUid && !item.teacherEmail)) continue;
      scoped.push({
        id: String(item.subjectId || ''),
        name: item.subjectName || null,
        code: item.subjectCode || item.code || null,
        assignedClass: d.classId || viewer.assignedClass || null,
        teacherUid: item.teacherUid || null,
        teacherEmail: item.teacherEmail || null,
        status: 'active',
      });
    }
  }

  return scoped;
}

const VALID_PORTALS = new Set<AvatarPortalContext>([
  'student_portal',
  'teacher_portal',
  'cr_portal',
  'admin_portal',
]);

function encodeFirestoreValue(val: any): Record<string, any> {
  if (val === null || val === undefined) {
    return { nullValue: null };
  }
  if (typeof val === 'boolean') {
    return { booleanValue: val };
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { nullValue: null };
    if (Number.isInteger(val) && Math.abs(val) <= 9007199254740991) {
      return { integerValue: String(val) };
    }
    return { doubleValue: val };
  }
  if (typeof val === 'string') {
    return { stringValue: val };
  }
  if (val instanceof Date) {
    return { timestampValue: val.toISOString() };
  }
  if (Array.isArray(val)) {
    const encodedValues = val
      .filter((item) => item !== undefined)
      .map((item) => encodeFirestoreValue(item));
    return encodedValues.length > 0
      ? { arrayValue: { values: encodedValues } }
      : { arrayValue: {} };
  }
  if (typeof val === 'object') {
    return {
      mapValue: {
        fields: encodeFirestoreFields(val as Record<string, any>),
      },
    };
  }
  return { stringValue: String(val) };
}

function encodeFirestoreFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (value !== undefined) {
      fields[key] = encodeFirestoreValue(value);
    }
  }
  return fields;
}

function createServerResetDbAdapter(): SystemResetDbAdapter {
  const baseDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    PROJECT_ID
  )}/databases/(default)/documents`;

  return {
    getDoc: async (collectionName, docId, callerIdToken) => {
      return fetchFirestoreDocument(collectionName, docId, callerIdToken);
    },
    setDoc: async (collectionName, docId, data, callerIdToken) => {
      if (adminDb) {
        try {
          await adminDb.collection(collectionName).doc(docId).set(data);
          return;
        } catch (err) {
          if (!callerIdToken) throw err;
          // Fall back to caller-authenticated Firestore REST write below
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        const url = `${baseDocUrl}/${encodeFirestorePathSegments(collectionName)}/${encodeURIComponent(docId)}`;
        const res = await fetch(url, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${callerIdToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ fields: encodeFirestoreFields(data) }),
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Firestore write failed (${res.status}): ${text.slice(0, 200)}`);
        }
      } finally {
        clearTimeout(timer);
      }
    },
    listDocs: async (collectionName, callerIdToken, maxDocs = 2500) => {
      if (adminDb) {
        try {
          const items: Array<{ id: string; data: Record<string, any> }> = [];
          const batchSize = 500;
          let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
          while (items.length < maxDocs) {
            const take = Math.min(batchSize, maxDocs - items.length);
            let query = adminDb
              .collection(collectionName)
              .orderBy(FieldPath.documentId())
              .limit(take);
            if (lastDoc) {
              query = query.startAfter(lastDoc);
            }
            const snap = await query.get();
            for (const d of snap.docs) {
              items.push({
                id: d.id,
                data: d.data() as Record<string, any>,
              });
            }
            if (snap.docs.length < take) break;
            lastDoc = snap.docs[snap.docs.length - 1];
          }
          return items;
        } catch (err) {
          if (!callerIdToken) throw err;
          // Fall back to caller-authenticated Firestore REST list below
        }
      }

      const items: Array<{ id: string; data: Record<string, any> }> = [];
      let pageToken: string | undefined;
      while (items.length < maxDocs) {
        const pageSize = Math.min(300, maxDocs - items.length);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        try {
          const params = new URLSearchParams({ pageSize: String(pageSize) });
          if (pageToken) params.set('pageToken', pageToken);
          const url = `${baseDocUrl}/${encodeFirestorePathSegments(collectionName)}?${params.toString()}`;
          const res = await fetch(url, {
            headers: {
              Authorization: `Bearer ${callerIdToken}`,
              Accept: 'application/json',
            },
            signal: controller.signal,
          });
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`Firestore list failed (${res.status}): ${text.slice(0, 200)}`);
          }
          const json: any = await res.json();
          const docs = Array.isArray(json?.documents) ? json.documents : [];
          for (const rawDoc of docs) {
            const decoded = decodeFirestoreDoc(rawDoc);
            if (!decoded) continue;
            const nameParts = typeof rawDoc.name === 'string' ? rawDoc.name.split('/') : [];
            const docId = nameParts[nameParts.length - 1] || String(decoded.id || '');
            items.push({ id: docId, data: decoded });
          }
          pageToken = typeof json?.nextPageToken === 'string' && json.nextPageToken ? json.nextPageToken : undefined;
          if (!pageToken || docs.length === 0) break;
        } finally {
          clearTimeout(timer);
        }
      }
      return items;
    },
    deleteDoc: async (collectionName, docId, callerIdToken) => {
      if (adminDb) {
        try {
          await adminDb.collection(collectionName).doc(docId).delete();
          return;
        } catch (err) {
          if (!callerIdToken) throw err;
          // Fall back to caller-authenticated Firestore REST delete below
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const url = `${baseDocUrl}/${encodeFirestorePathSegments(collectionName)}/${encodeURIComponent(docId)}`;
        const res = await fetch(url, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${callerIdToken}`,
          },
          signal: controller.signal,
        });
        if (!res.ok && res.status !== 404) {
          const text = await res.text().catch(() => '');
          throw new Error(`Firestore delete failed (${res.status}): ${text.slice(0, 200)}`);
        }
      } finally {
        clearTimeout(timer);
      }
    },
    addDoc: async (collectionName, data, callerIdToken) => {
      if (adminDb) {
        try {
          const ref = await adminDb.collection(collectionName).add(data);
          return ref.id;
        } catch (err) {
          if (!callerIdToken) throw err;
          // Fall back to caller-authenticated Firestore REST addDoc below
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const url = `${baseDocUrl}/${encodeFirestorePathSegments(collectionName)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${callerIdToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ fields: encodeFirestoreFields(data) }),
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Firestore addDoc failed (${res.status}): ${text.slice(0, 200)}`);
        }
        const json: any = await res.json();
        const nameParts = typeof json?.name === 'string' ? json.name.split('/') : [];
        return nameParts[nameParts.length - 1] || '';
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function createTeacherInvitationDbAdapter(): PushDbAdapter {
  const resetAdapter = createServerResetDbAdapter();
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    PROJECT_ID
  )}/databases/(default)/documents`;
  let restTxQueue: Promise<unknown> = Promise.resolve();

  const fetchDocOptionalToken = async (
    collectionName: string,
    docId: string,
    callerIdToken: string
  ): Promise<Record<string, any> | null> => {
    if (!docId) return null;
    if (adminDb) {
      try {
        const snap = await adminDb.collection(collectionName).doc(docId).get();
        return snap.exists ? (snap.data() as Record<string, any>) : null;
      } catch (err) {
        if (!callerIdToken) throw err;
        // Fall back to caller-authenticated Firestore REST getDoc below
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const url = `${baseUrl}/${encodeFirestorePathSegments(collectionName)}/${encodeURIComponent(docId)}`;
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (callerIdToken) headers.Authorization = `Bearer ${callerIdToken}`;
      const res = await fetch(url, { headers, signal: controller.signal });
      if (res.status === 404) return null;
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore getDoc failed (${res.status}): ${text.slice(0, 200)}`);
      }
      const json = await res.json();
      return decodeFirestoreDoc(json);
    } finally {
      clearTimeout(timer);
    }
  };

  const findInvitationByCode = async (
    normalizedCode: string,
    callerIdToken: string
  ): Promise<{ id: string; data: Record<string, any> } | null> => {
    if (!normalizedCode) return null;
    if (adminDb) {
      try {
        const snap = await adminDb
          .collection('subjectInvitations')
          .where('invitationCode', '==', normalizedCode)
          .limit(1)
          .get();
        if (snap.empty) return null;
        const first = snap.docs[0];
        return { id: first.id, data: first.data() as Record<string, any> };
      } catch (err) {
        if (!callerIdToken) throw err;
        // Fall back to caller-authenticated Firestore REST query below
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const url = `${baseUrl}:runQuery`;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (callerIdToken) headers.Authorization = `Bearer ${callerIdToken}`;
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'subjectInvitations' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'invitationCode' },
                op: 'EQUAL',
                value: { stringValue: normalizedCode },
              },
            },
            limit: 1,
          },
        }),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const rows: any = await res.json();
      if (!Array.isArray(rows)) return null;
      for (const row of rows) {
        if (!row?.document) continue;
        const decoded = decodeFirestoreDoc(row.document);
        if (!decoded) continue;
        const parts = typeof row.document.name === 'string' ? row.document.name.split('/') : [];
        const docId = parts[parts.length - 1] || String(decoded.id || '');
        return { id: docId, data: decoded };
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const queryFirestoreDocs = async (
    collectionName: string,
    filters: FirestoreFieldFilter[],
    callerIdToken: string,
    maxDocs = 500,
    queryOptions?: FirestoreQueryOptions
  ): Promise<Array<{ id: string; data: Record<string, any> }>> => {
    const cleanCol = encodeFirestorePathSegments(collectionName);
    if (!cleanCol) return [];

    if (adminDb) {
      try {
        const opMap: Record<NonNullable<FirestoreFieldFilter['op']>, FirebaseFirestore.WhereFilterOp> = {
          EQUAL: '==',
          NOT_EQUAL: '!=',
          IN: 'in',
          GREATER_THAN: '>',
          GREATER_THAN_OR_EQUAL: '>=',
          LESS_THAN: '<',
          LESS_THAN_OR_EQUAL: '<=',
        };
        let q: FirebaseFirestore.Query = adminDb.collection(collectionName);
        for (const f of filters) {
          q = q.where(f.field, opMap[f.op || 'EQUAL'], f.value);
        }
        if (queryOptions?.orderBy?.field) {
          q = q.orderBy(queryOptions.orderBy.field, queryOptions.orderBy.direction === 'desc' ? 'desc' : 'asc');
        }
        const snap = maxDocs >= 100_000 ? await q.get() : await q.limit(maxDocs).get();
        return snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> }));
      } catch (err) {
        if (!callerIdToken) throw err;
        // Fall back to caller-authenticated Firestore REST :runQuery below
      }
    }

    const segments = collectionName.split('/').filter(Boolean);
    const collectionId = segments[segments.length - 1];
    const parentSegments = segments.slice(0, -1);
    const runQueryUrl =
      parentSegments.length > 0
        ? `${baseUrl}/${parentSegments.map((s) => encodeURIComponent(s)).join('/')}:runQuery`
        : `${baseUrl}:runQuery`;

    const fieldFilters = filters.map((f) => ({
      fieldFilter: {
        field: { fieldPath: f.field },
        op: f.op || 'EQUAL',
        value: encodeFirestoreValue(f.value),
      },
    }));

    const structuredQuery: Record<string, any> = {
      from: [{ collectionId }],
    };
    if (queryOptions?.orderBy?.field) {
      structuredQuery.orderBy = [
        {
          field: { fieldPath: queryOptions.orderBy.field },
          direction: queryOptions.orderBy.direction === 'desc' ? 'DESCENDING' : 'ASCENDING',
        },
      ];
    }
    if (maxDocs < 100_000) {
      structuredQuery.limit = maxDocs;
    }
    if (fieldFilters.length === 1) {
      structuredQuery.where = fieldFilters[0];
    } else if (fieldFilters.length > 1) {
      structuredQuery.where = {
        compositeFilter: {
          op: 'AND',
          filters: fieldFilters,
        },
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (callerIdToken) headers.Authorization = `Bearer ${callerIdToken}`;
      const res = await fetch(runQueryUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ structuredQuery }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore query failed (${res.status}): ${text.slice(0, 200)}`);
      }
      const rows: any = await res.json();
      if (!Array.isArray(rows)) return [];
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const row of rows) {
        if (!row?.document) continue;
        const decoded = decodeFirestoreDoc(row.document);
        if (!decoded) continue;
        const parts = typeof row.document.name === 'string' ? row.document.name.split('/') : [];
        const docId = parts[parts.length - 1] || String(decoded.id || '');
        out.push({ id: docId, data: decoded });
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  };

  const patchDocWithMask = async (
    collectionName: string,
    docId: string,
    partialData: Record<string, any>,
    callerIdToken: string
  ): Promise<void> => {
    const cleanEntries = Object.entries(partialData).filter(([, v]) => v !== undefined);
    if (cleanEntries.length === 0) return;
    const cleanData = Object.fromEntries(cleanEntries);
    if (adminDb) {
      try {
        await adminDb.collection(collectionName).doc(docId).set(cleanData, { merge: true });
        return;
      } catch (err) {
        if (!callerIdToken) throw err;
        // Fall back to caller-authenticated Firestore REST patch below
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const params = new URLSearchParams();
      for (const key of Object.keys(cleanData)) {
        params.append('updateMask.fieldPaths', key);
      }
      const url = `${baseUrl}/${encodeFirestorePathSegments(collectionName)}/${encodeURIComponent(
        docId
      )}?${params.toString()}`;
      const res = await fetch(url, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${callerIdToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fields: encodeFirestoreFields(cleanData) }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore patch failed (${res.status}): ${text.slice(0, 200)}`);
      }
    } finally {
      clearTimeout(timer);
    }
  };

  const commitFirestoreWrites = async (
    writes: Array<Record<string, any>>,
    callerIdToken: string
  ): Promise<void> => {
    if (writes.length === 0) return;
    const commitUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      PROJECT_ID
    )}/databases/(default)/documents:commit`;

    // Firestore commit supports max 500 writes. Keep state-transition writes at the tail together.
    let offset = 0;
    while (offset < writes.length) {
      const remaining = writes.length - offset;
      const take = remaining > 490 ? 480 : remaining;
      const chunk = writes.slice(offset, offset + take);
      offset += take;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch(commitUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${callerIdToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ writes: chunk }),
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Firestore write failed (${res.status}): ${text.slice(0, 200)}`);
        }
      } finally {
        clearTimeout(timer);
      }
    }
  };

  return {
    getDoc: fetchDocOptionalToken,
    setDoc: resetAdapter.setDoc,
    patchDoc: patchDocWithMask,
    listDocs: resetAdapter.listDocs,
    queryDocs: queryFirestoreDocs,
    addDoc: resetAdapter.addDoc,
    deleteDoc: (collection, docId, idToken = '') => resetAdapter.deleteDoc(collection, docId, idToken),
    findInvitationByCode,
    runTransaction: async <T>(
      callerIdToken: string,
      fn: (tx: TeacherInvitationTxContext) => Promise<T>
    ): Promise<T> => {
      if (adminDb) {
        return adminDb.runTransaction(async (firestoreTx) => {
          const opMap: Record<
            NonNullable<FirestoreFieldFilter['op']>,
            FirebaseFirestore.WhereFilterOp
          > = {
            EQUAL: '==',
            NOT_EQUAL: '!=',
            IN: 'in',
            GREATER_THAN: '>',
            GREATER_THAN_OR_EQUAL: '>=',
            LESS_THAN: '<',
            LESS_THAN_OR_EQUAL: '<=',
          };
          const txCtx: TeacherInvitationTxContext = {
            getDoc: async (col, docId) => {
              if (!docId) return null;
              const ref = adminDb.collection(col).doc(docId);
              const snap = await firestoreTx.get(ref);
              return snap.exists ? (snap.data() as Record<string, any>) : null;
            },
            listDocs: async (col, maxDocs = 500) => {
              const q: FirebaseFirestore.Query =
                maxDocs >= 100_000 ? adminDb.collection(col) : adminDb.collection(col).limit(maxDocs);
              const snap = await firestoreTx.get(q);
              return snap.docs.map((d) => ({
                id: d.id,
                data: d.data() as Record<string, any>,
              }));
            },
            queryDocs: async (col, filters, maxDocs = 500, queryOptions?: FirestoreQueryOptions) => {
              let q: FirebaseFirestore.Query = adminDb.collection(col);
              for (const f of filters) {
                q = q.where(f.field, opMap[f.op || 'EQUAL'], f.value);
              }
              if (queryOptions?.orderBy?.field) {
                q = q.orderBy(
                  queryOptions.orderBy.field,
                  queryOptions.orderBy.direction === 'desc' ? 'desc' : 'asc'
                );
              }
              const bounded = maxDocs >= 100_000 ? q : q.limit(maxDocs);
              const snap = await firestoreTx.get(bounded);
              return snap.docs.map((d) => ({
                id: d.id,
                data: d.data() as Record<string, any>,
              }));
            },
            findInvitationByCode: async (normalizedCode) => {
              const q = adminDb
                .collection('subjectInvitations')
                .where('invitationCode', '==', normalizedCode)
                .limit(1);
              const snap = await firestoreTx.get(q);
              if (snap.empty) return null;
              const first = snap.docs[0];
              return { id: first.id, data: first.data() as Record<string, any> };
            },
            setDoc: async (col, docId, data) => {
              const ref = adminDb.collection(col).doc(docId);
              firestoreTx.set(ref, data);
            },
            patchDoc: async (col, docId, partialData) => {
              const cleanEntries = Object.entries(partialData).filter(([, v]) => v !== undefined);
              if (cleanEntries.length === 0) return;
              const ref = adminDb.collection(col).doc(docId);
              firestoreTx.set(ref, Object.fromEntries(cleanEntries), { merge: true });
            },
            addDoc: async (col, data) => {
              const ref = adminDb.collection(col).doc();
              firestoreTx.set(ref, data);
              return ref.id;
            },
          };
          return fn(txCtx);
        });
      }

      const runSerialized = async (): Promise<T> => {
        interface StagedWrite {
          col: string;
          docId: string;
          mode: 'set' | 'patch';
          data: Record<string, any>;
        }
        const stagedWrites: StagedWrite[] = [];
        const normalizeCol = (col: string) => col.split('/').filter(Boolean).join('/');
        const matchesFilters = (docData: Record<string, any>, filters: FirestoreFieldFilter[]) =>
          filters.every((f) => {
            const op = f.op || 'EQUAL';
            const val = docData?.[f.field];
            if (op === 'EQUAL') return val === f.value;
            if (op === 'NOT_EQUAL') return val !== f.value;
            if (op === 'IN') return Array.isArray(f.value) && f.value.includes(val);
            if (op === 'GREATER_THAN') return val > f.value;
            if (op === 'GREATER_THAN_OR_EQUAL') return val >= f.value;
            if (op === 'LESS_THAN') return val < f.value;
            if (op === 'LESS_THAN_OR_EQUAL') return val <= f.value;
            return true;
          });

        const applyStagedOverlay = (
          col: string,
          docId: string,
          base: Record<string, any> | null
        ): Record<string, any> | null => {
          const cleanCol = normalizeCol(col);
          let current = base ? { ...base } : null;
          for (const w of stagedWrites) {
            if (w.col !== cleanCol || w.docId !== docId) continue;
            if (w.mode === 'set') {
              current = { ...w.data };
            } else {
              current = { ...(current || {}), ...w.data };
            }
          }
          return current;
        };

        const txCtx: TeacherInvitationTxContext = {
          getDoc: async (col, docId) => {
            const base = await fetchDocOptionalToken(col, docId, callerIdToken);
            return applyStagedOverlay(col, docId, base);
          },
          listDocs: async (col, maxDocs = 500) => {
            const cleanCol = normalizeCol(col);
            const rows = await resetAdapter.listDocs(col, callerIdToken, maxDocs);
            const map = new Map<string, Record<string, any>>();
            for (const item of rows) map.set(item.id, item.data);
            for (const w of stagedWrites) {
              if (w.col !== cleanCol) continue;
              const prev = map.get(w.docId);
              map.set(w.docId, w.mode === 'set' ? { ...w.data } : { ...(prev || {}), ...w.data });
            }
            return Array.from(map.entries())
              .slice(0, maxDocs)
              .map(([id, data]) => ({ id, data }));
          },
          queryDocs: async (col, filters, maxDocs = 500) => {
            const cleanCol = normalizeCol(col);
            const rows = await queryFirestoreDocs(col, filters, callerIdToken, maxDocs);
            const map = new Map<string, Record<string, any>>();
            for (const item of rows) map.set(item.id, item.data);
            for (const w of stagedWrites) {
              if (w.col !== cleanCol) continue;
              const prev = map.get(w.docId);
              const merged = w.mode === 'set' ? { ...w.data } : { ...(prev || {}), ...w.data };
              if (matchesFilters(merged, filters)) {
                map.set(w.docId, merged);
              } else {
                map.delete(w.docId);
              }
            }
            return Array.from(map.entries())
              .slice(0, maxDocs)
              .map(([id, data]) => ({ id, data }));
          },
          findInvitationByCode: async (code) => {
            for (let i = stagedWrites.length - 1; i >= 0; i -= 1) {
              const w = stagedWrites[i];
              if (w.col === 'subjectInvitations' && w.data?.invitationCode === code) {
                return { id: w.docId, data: w.data };
              }
            }
            return findInvitationByCode(code, callerIdToken);
          },
          setDoc: async (col, docId, data) => {
            stagedWrites.push({
              col: normalizeCol(col),
              docId,
              mode: 'set',
              data: { ...data },
            });
          },
          patchDoc: async (col, docId, partialData) => {
            const cleanEntries = Object.entries(partialData).filter(([, v]) => v !== undefined);
            if (cleanEntries.length === 0) return;
            stagedWrites.push({
              col: normalizeCol(col),
              docId,
              mode: 'patch',
              data: Object.fromEntries(cleanEntries),
            });
          },
          addDoc: async (col, data) => {
            const docId = `auto_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
            stagedWrites.push({
              col: normalizeCol(col),
              docId,
              mode: 'set',
              data: { ...data },
            });
            return docId;
          },
        };

        const result = await fn(txCtx);

        if (stagedWrites.length > 0) {
          // Coalesce multiple staged writes to the same document so Firestore :commit receives at most 1 write per entity
          const coalescedOrder: string[] = [];
          const coalescedMap = new Map<string, StagedWrite>();
          for (const w of stagedWrites) {
            const key = `${w.col}::${w.docId}`;
            const existing = coalescedMap.get(key);
            if (!existing) {
              coalescedOrder.push(key);
              coalescedMap.set(key, { ...w, data: { ...w.data } });
            } else if (w.mode === 'set') {
              coalescedMap.set(key, { ...w, data: { ...w.data } });
            } else {
              coalescedMap.set(key, {
                col: w.col,
                docId: w.docId,
                mode: existing.mode,
                data: { ...existing.data, ...w.data },
              });
            }
          }

          const firestoreWrites: Array<Record<string, any>> = [];
          for (const key of coalescedOrder) {
            const w = coalescedMap.get(key)!;
            const cleanEntries = Object.entries(w.data).filter(([, v]) => v !== undefined);
            const cleanData = Object.fromEntries(cleanEntries);
            if (w.mode === 'patch' && cleanEntries.length === 0) continue;
            const docName = `projects/${PROJECT_ID}/databases/(default)/documents/${w.col}/${w.docId}`;
            const writeObj: Record<string, any> = {
              update: {
                name: docName,
                fields: encodeFirestoreFields(cleanData),
              },
            };
            if (w.mode === 'patch') {
              writeObj.updateMask = {
                fieldPaths: Object.keys(cleanData),
              };
            }
            firestoreWrites.push(writeObj);
          }

          await commitFirestoreWrites(firestoreWrites, callerIdToken);
        }

        return result;
      };

      const next = restTxQueue.then(runSerialized, runSerialized);
      restTxQueue = next.catch(() => {});
      return next;
    },
  };
}

export interface ServerAppOptions {
  skipVite?: boolean;
  verifyCallerOverride?: (req: Request) => Promise<VerifiedCaller | null>;
  fetchUserOverride?: (
    uid: string,
    email: string | undefined,
    idToken: string
  ) => Promise<Partial<AdminUser> | null>;
  fetchSubjectsOverride?: (
    viewer: Partial<AdminUser>,
    idToken: string
  ) => Promise<TeacherScopeSubject[]>;
  fetchStudentSubjectsOverride?: (
    viewer: Partial<AdminUser>,
    idToken: string
  ) => Promise<TeacherScopeSubject[]>;
  systemResetDbOverride?: SystemResetDbAdapter;
  systemResetNowOverride?: () => number;
  teacherInvitationDbOverride?: TeacherInvitationDbAdapter;
  teacherInvitationNowOverride?: () => number;
  academicDeletionDbOverride?: AcademicDeletionDbAdapter;
  academicDeletionAuthDeleteOverride?: (uid: string) => Promise<void>;
  academicDeletionNowOverride?: () => number;
  academicStructureDbOverride?: AcademicStructureDbAdapter;
  academicStructureNowOverride?: () => number;
  academicCalendarDbOverride?: PushDbAdapter;
  academicCalendarNowOverride?: () => number;
  quizDbOverride?: QuizDbAdapter;
  quizNowOverride?: () => number;
  attendanceDbOverride?: SmartAttendanceDbAdapter;
  attendanceNowOverride?: () => number;
  classCancellationDbOverride?: ClassCancellationDbAdapter;
  classCancellationNowOverride?: () => number;
  classCancellationChunkSize?: number;
  classCancellationOnBeforeNotificationWrite?: ClassCancellationHandlerOptions['onBeforeNotificationWrite'];
  notificationDbOverride?: PushDbAdapter;
  notificationNowOverride?: () => number;
  notificationHasAdminDbOverride?: boolean;
  notificationCronSecret?: string;
  notificationSchedulerAuthMode?: string;
  notificationIsProduction?: boolean;
  notificationRequireHttps?: boolean;
  notificationMaxProcessingMs?: number;
  notificationMaxJobsPerTick?: number;
  notificationMaxDevicesPerTick?: number;
  notificationPushConcurrency?: number;
  notificationLeaseDurationMs?: number;
  notificationMaxRetryAttempts?: number;
  notificationRetryBaseDelayMs?: number;
  notificationRateLimitMaxPerMinute?: number;
  notificationRateLimitWindowMs?: number;
  notificationEnablePlanQueue?: boolean;
  notificationPlanHorizonDays?: number;
  notificationDailyReadQuota?: number;
  notificationOnLog?: (entry: Record<string, any>) => void;
  pushSendOverride?: PushSendFn;
  skipBackgroundScheduler?: boolean;
  brandingDocReaderOverride?: () => Promise<BrandingDocumentRecord | null>;
  brandingIconFetchOverride?: typeof fetch;
}

export async function createServerApp(options: ServerAppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Baseline iframe-compatible HTTP security headers
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self)');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Lightweight sliding-window rate limiter for upload, invitation verify, and push broadcast routes
  const createRateLimiter = (windowMs: number, maxRequests: number) => {
    const hits = new Map<string, number[]>();
    return (req: Request, res: Response, next: NextFunction) => {
      const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
      const key = `${clientIp}:${req.baseUrl}${req.path}`;
      const nowMs = Date.now();
      const recent = (hits.get(key) || []).filter((ts) => nowMs - ts < windowMs);
      if (recent.length >= maxRequests) {
        res.status(429).json({
          error: 'Too many requests. Please wait a moment before trying again.',
          code: 'RATE_LIMITED',
        });
        return;
      }
      recent.push(nowMs);
      hits.set(key, recent);
      if (hits.size > 5000) {
        for (const [k, list] of hits.entries()) {
          if (list.every((ts) => nowMs - ts >= windowMs)) hits.delete(k);
        }
      }
      next();
    };
  };

  // Keep global JSON limit tight (1 MB); apply 20 MB body parser strictly to /api/upload
  const uploadBodyParser = express.json({ limit: '20mb' });
  const defaultJsonParser = express.json({ limit: '1mb' });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/api/upload') {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });

  const authenticate = options.verifyCallerOverride || verifyCaller;
  const loadUser = options.fetchUserOverride || fetchUserProfileDoc;
  const loadTeacherSubjects = options.fetchSubjectsOverride || fetchTeacherSubjectsForViewer;
  const loadStudentSubjects = options.fetchStudentSubjectsOverride || fetchStudentScopedSubjectsForViewer;
  const invitationDb = options.teacherInvitationDbOverride || createTeacherInvitationDbAdapter();

  app.use('/api/teacher-invitations/verify', createRateLimiter(15 * 60 * 1000, 30));
  app.use('/api/push/dispatch', createRateLimiter(60 * 1000, 30));

  // Health & diagnostics (never leaks secrets)
  const localBackgroundTickerEnabled = shouldStartLocalBackgroundTicker(
    process.env,
    options.skipBackgroundScheduler
  );

  // Instantiate notification scheduler controller early so GET /api/health can report live aggregate diagnostics
  const notificationDb = options.notificationDbOverride || invitationDb;
  const schedulerFirestoreMode =
    options.notificationHasAdminDbOverride === false
      ? 'rest_fallback'
      : adminDb || options.notificationHasAdminDbOverride === true
        ? 'admin_sdk'
        : 'rest_fallback';
  const scheduleNotificationController = createScheduleNotificationController({
    authenticate,
    db: notificationDb,
    now: options.notificationNowOverride,
    hasAdminDb: options.notificationHasAdminDbOverride ?? Boolean(adminDb || options.notificationDbOverride),
    cronSecret: options.notificationCronSecret,
    schedulerAuthMode: options.notificationSchedulerAuthMode,
    isProduction: options.notificationIsProduction,
    requireHttps: options.notificationRequireHttps,
    maxProcessingMs: options.notificationMaxProcessingMs,
    maxJobsPerTick: options.notificationMaxJobsPerTick,
    maxDevicesPerTick: options.notificationMaxDevicesPerTick,
    pushConcurrency: options.notificationPushConcurrency,
    leaseDurationMs: options.notificationLeaseDurationMs,
    maxRetryAttempts: options.notificationMaxRetryAttempts,
    retryBaseDelayMs: options.notificationRetryBaseDelayMs,
    rateLimitMaxPerMinute: options.notificationRateLimitMaxPerMinute,
    rateLimitWindowMs: options.notificationRateLimitWindowMs,
    enablePlanQueue: options.notificationEnablePlanQueue ?? adminRuntimeConfig.isProduction,
    planHorizonDays: options.notificationPlanHorizonDays,
    dailyReadQuota: options.notificationDailyReadQuota,
    runtimeDiagnostics: {
      projectId: PROJECT_ID,
      databaseId: '(default)',
      firestoreMode: schedulerFirestoreMode,
      credentialSource: adminRuntimeConfig.credentialSource,
      cloudRunDetected: adminRuntimeConfig.isCloudRun,
      serviceName: process.env.K_SERVICE || null,
      revisionName: process.env.K_REVISION || null,
    },
    onLog: options.notificationOnLog,
    sendNotificationFn: options.pushSendOverride,
  });

  app.get('/api/health', async (_req: Request, res: Response) => {
    const cfg = getCloudinaryServerConfig();
    const webPushConfigured = isPushVapidConfigured();
    const firestoreMode =
      options.notificationHasAdminDbOverride === false
        ? 'rest_fallback'
        : adminDb || options.notificationHasAdminDbOverride === true
          ? 'admin_sdk'
          : 'rest_fallback';

    const schedulerHealth = scheduleNotificationController.getHealthSnapshot();
    let lastSuccessfulSchedulerTickAt = schedulerHealth.lastSuccessfulSchedulerTickAt;
    let lastSchedulerTickStatus = schedulerHealth.lastSchedulerTickStatus;
    let pendingSchedulerWorkCount = schedulerHealth.pendingSchedulerWorkCount;
    let lastSchedulerProcessingDurationMs = schedulerHealth.lastSchedulerProcessingDurationMs;

    // Hydrate persisted aggregate scheduler state on cold start when Admin DB is available
    if (!lastSuccessfulSchedulerTickAt && (adminDb || options.notificationDbOverride)) {
      const persistedState = await notificationDb
        .getDoc('notificationSchedulerState', 'runtime', '')
        .catch(() => null);
      if (persistedState) {
        lastSuccessfulSchedulerTickAt =
          typeof persistedState.lastSuccessfulSchedulerTickAt === 'string'
            ? persistedState.lastSuccessfulSchedulerTickAt
            : null;
        if (
          persistedState.lastSchedulerTickStatus === 'ok' ||
          persistedState.lastSchedulerTickStatus === 'partial_backlog' ||
          persistedState.lastSchedulerTickStatus === 'error' ||
          persistedState.lastSchedulerTickStatus === 'idle'
        ) {
          lastSchedulerTickStatus = persistedState.lastSchedulerTickStatus;
        }
        if (typeof persistedState.pendingSchedulerWorkCount === 'number') {
          pendingSchedulerWorkCount = persistedState.pendingSchedulerWorkCount;
        }
        if (typeof persistedState.lastSchedulerProcessingDurationMs === 'number') {
          lastSchedulerProcessingDurationMs = persistedState.lastSchedulerProcessingDurationMs;
        }
      }
    }

    res.json({
      status: adminInitError && adminRuntimeConfig.isProduction ? 'degraded' : 'healthy',
      service: 'AWKUM ClassHub API',
      firebaseAdmin: {
        projectId: PROJECT_ID,
        firestoreMode,
        credentialSource: adminRuntimeConfig.credentialSource,
        cloudRunDetected: adminRuntimeConfig.isCloudRun,
        initialized: !adminInitError,
      },
      cloudinary: {
        cloud_name: cfg.cloudName,
        configured: cfg.configured,
        status: cfg.configured ? 'connected' : 'missing_credentials',
      },
      notifications: {
        schedulerMode: schedulerHealth.schedulerMode,
        schedulerAuthMode: schedulerHealth.schedulerAuthMode,
        schedulerAuthConfigured: schedulerHealth.schedulerAuthConfigured,
        cronSecretConfigured: schedulerHealth.schedulerAuthConfigured,
        webPushConfigured,
        backgroundTickerEnabled: localBackgroundTickerEnabled,
        clientPollingAuthoritative: false,
        firebaseAdminFirestoreMode: firestoreMode,
        lastSuccessfulSchedulerTickAt,
        lastSchedulerTickStatus,
        pendingSchedulerWorkCount,
        lastSchedulerProcessingDurationMs,
        lastSchedulerErrorStage: schedulerHealth.lastSchedulerErrorStage,
        lastSchedulerErrorCode: schedulerHealth.lastSchedulerErrorCode,
        lastSchedulerCorrelationId: schedulerHealth.lastSchedulerCorrelationId,
      },
      timestamp: new Date().toISOString(),
    });
  });

  // 1. Signed Cloudinary Upload Parameters for authenticated owner profile image
  app.post('/api/profile-image/signature', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({
        error: 'Authentication required to upload a profile photo.',
        code: 'UNAUTHENTICATED',
      });
      return;
    }

    const cfg = getCloudinaryServerConfig();
    if (!cfg.configured) {
      res.status(503).json({
        error:
          'Cloudinary server credentials are not configured yet. Please configure CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET.',
        code: 'CLOUDINARY_NOT_CONFIGURED',
      });
      return;
    }

    const { version, contentType, bytes } = req.body || {};
    const numVersion = Number(version);
    const numBytes = Number(bytes);
    if (!Number.isFinite(numVersion) || numVersion <= 0) {
      res.status(400).json({ error: 'Invalid upload version.', code: 'INVALID_VERSION' });
      return;
    }
    if (contentType !== 'image/webp' && contentType !== 'image/jpeg') {
      res.status(400).json({ error: 'Unsupported optimized image type.', code: 'INVALID_MIME' });
      return;
    }
    if (!Number.isFinite(numBytes) || numBytes <= 0 || numBytes > 524288) {
      res.status(400).json({ error: 'Optimized image exceeds 512 KB limit.', code: 'SIZE_EXCEEDED' });
      return;
    }

    // Verify caller account is not suspended
    const callerProfile = await loadUser(caller.uid, caller.email, caller.idToken);
    if (callerProfile?.status === 'suspended') {
      res.status(403).json({
        error: 'Suspended accounts cannot update profile images.',
        code: 'ACCOUNT_SUSPENDED',
      });
      return;
    }

    try {
      configureCloudinarySdk(cfg);
      const { folder, publicId, fullPublicId } = buildProfileImageCloudinaryTarget(
        caller.uid,
        numVersion
      );
      const timestamp = Math.floor(Date.now() / 1000);
      const paramsToSign = {
        folder,
        overwrite: 'false',
        public_id: publicId,
        timestamp,
        type: 'authenticated',
      };
      const signature = cloudinary.utils.api_sign_request(paramsToSign, cfg.apiSecret);

      res.json({
        cloudName: cfg.cloudName,
        apiKey: cfg.apiKey,
        timestamp,
        signature,
        folder,
        publicId,
        fullPublicId,
        overwrite: 'false',
        type: 'authenticated',
        uploadUrl: `https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/image/upload`,
      });
    } catch (err: any) {
      res.status(400).json({
        error: err?.message || 'Unable to generate upload signature.',
        code: 'SIGNATURE_ERROR',
      });
    }
  });

  // 2. Private RBAC-Verified Profile Image Delivery Proxy
  app.get('/api/profile-image/view/:targetUid', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    const targetUid = String(req.params.targetUid || '').trim();
    if (!targetUid || targetUid.includes('/') || targetUid.includes('..')) {
      res.status(400).json({ error: 'Invalid target student identifier.', code: 'INVALID_TARGET' });
      return;
    }

    const rawPortal = String(req.query.portal || 'student_portal').trim() as AvatarPortalContext;
    const portalContext: AvatarPortalContext = VALID_PORTALS.has(rawPortal)
      ? rawPortal
      : 'student_portal';

    const cfg = getCloudinaryServerConfig();
    if (!cfg.configured) {
      res.status(503).json({
        error: 'Cloudinary server credentials are not configured.',
        code: 'CLOUDINARY_NOT_CONFIGURED',
      });
      return;
    }

    const [viewerDoc, initialTargetDoc] = await Promise.all([
      loadUser(caller.uid, caller.email, caller.idToken),
      targetUid === caller.uid ? Promise.resolve(null) : loadUser(targetUid, undefined, caller.idToken),
    ]);

    let targetDoc = initialTargetDoc;
    if (targetUid !== caller.uid && !targetDoc) {
      const tpDoc = await fetchFirestoreDocument('teacherProfiles', targetUid, caller.idToken).catch(
        () => null
      );
      if (tpDoc) {
        targetDoc = {
          ...tpDoc,
          uid: String(tpDoc.uid || targetUid),
          role: 'teacher',
          roles: ['teacher'],
        } as Partial<AdminUser>;
      }
    }

    const effectiveViewer: Partial<AdminUser> = viewerDoc || {
      uid: caller.uid,
      email: caller.email,
      role: 'student',
      status: 'active',
    };
    const effectiveTarget = targetUid === caller.uid ? effectiveViewer : targetDoc;

    if (!effectiveTarget) {
      res.status(403).json({ error: 'Access denied or target profile unavailable.', code: 'FORBIDDEN' });
      return;
    }

    let teacherSubjects: TeacherScopeSubject[] | undefined;
    let studentScopedSubjects: TeacherScopeSubject[] | undefined;

    if (
      portalContext === 'teacher_portal' &&
      (effectiveViewer.role === 'teacher' || effectiveViewer.roles?.includes('teacher')) &&
      effectiveViewer.teacherStatus === 'active'
    ) {
      teacherSubjects = await loadTeacherSubjects(effectiveViewer, caller.idToken);
    } else if (
      portalContext === 'student_portal' &&
      targetUid !== caller.uid &&
      isTargetTeacherProfile(effectiveTarget)
    ) {
      studentScopedSubjects = await loadStudentSubjects(effectiveViewer, caller.idToken);
    }

    const decision = evaluateProfileImageVisibility({
      viewer: effectiveViewer,
      target: {
        uid: effectiveTarget.uid || targetUid,
        id: effectiveTarget.id || targetUid,
        email: effectiveTarget.email,
        assignedClass: effectiveTarget.assignedClass,
        subjectIds: (effectiveTarget as any).subjectIds,
        role: effectiveTarget.role,
        roles: effectiveTarget.roles,
        teacherStatus: effectiveTarget.teacherStatus,
        profileImage: effectiveTarget.profileImage ?? null,
      },
      portalContext,
      teacherSubjects,
      studentScopedSubjects,
    });

    if (!decision.allowed) {
      res.status(403).json({
        error: 'You are not authorized to view this profile image.',
        code: 'FORBIDDEN',
        reason: decision.reason,
      });
      return;
    }

    const meta = effectiveTarget.profileImage as ProfileImageMetadata | null | undefined;
    if (!meta?.publicId || !isValidProfileImagePublicIdForUid(meta.publicId, targetUid)) {
      res.status(404).json({ error: 'Profile image not found.', code: 'NOT_FOUND' });
      return;
    }

    configureCloudinarySdk(cfg);
    const format = meta.format || 'webp';
    const signedUrl = cloudinary.url(meta.publicId, {
      type: 'authenticated',
      resource_type: 'image',
      sign_url: true,
      secure: true,
      format,
      version: meta.cloudinaryVersion || undefined,
      analytics: false,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      let upstream = await fetch(signedUrl, { signal: controller.signal });
      if (!upstream.ok && (upstream.status === 401 || upstream.status === 403 || upstream.status === 404)) {
        const downloadUrl = cloudinary.utils.private_download_url(meta.publicId, format, {
          type: 'authenticated',
          resource_type: 'image',
          expires_at: Math.floor(Date.now() / 1000) + 60,
        });
        upstream = await fetch(downloadUrl, { signal: controller.signal });
      }

      if (!upstream.ok) {
        res.status(upstream.status === 404 ? 404 : 502).json({
          error: 'Unable to retrieve protected profile image from Cloudinary.',
          code: 'CLOUDINARY_FETCH_FAILED',
        });
        return;
      }

      const contentType =
        upstream.headers.get('content-type') ||
        (format === 'jpg' || format === 'jpeg' ? 'image/jpeg' : 'image/webp');
      const arrayBuffer = await upstream.arrayBuffer();

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(Buffer.from(arrayBuffer));
    } catch (err: any) {
      res.status(504).json({
        error: err?.name === 'AbortError' ? 'Image retrieval timed out.' : 'Failed to stream image.',
        code: 'UPSTREAM_TIMEOUT',
      });
    } finally {
      clearTimeout(timer);
    }
  });

  // 3. Safe Authenticated Cleanup for Replaced, Removed, or Orphaned Profile Images
  app.post('/api/profile-image/cleanup', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    const { publicId } = req.body || {};
    if (typeof publicId !== 'string' || !isValidProfileImagePublicIdForUid(publicId, caller.uid)) {
      res.status(403).json({
        error: 'Forbidden: You can only clean up your own profile image assets.',
        code: 'FORBIDDEN',
      });
      return;
    }

    const cfg = getCloudinaryServerConfig();
    if (!cfg.configured) {
      res.status(503).json({
        error: 'Cloudinary server credentials are not configured.',
        code: 'CLOUDINARY_NOT_CONFIGURED',
      });
      return;
    }

    // Refuse destroying a currently active profile image referenced in Firestore
    const callerDoc = await loadUser(caller.uid, caller.email, caller.idToken);
    if (callerDoc?.profileImage?.publicId === publicId) {
      res.status(409).json({
        error: 'Refusing to delete an active profile image still referenced in Firestore.',
        code: 'ASSET_STILL_ACTIVE',
      });
      return;
    }

    try {
      configureCloudinarySdk(cfg);
      const result = await cloudinary.uploader.destroy(publicId, {
        type: 'authenticated',
        resource_type: 'image',
        invalidate: true,
      });
      res.json({ success: true, result: result?.result || 'ok' });
    } catch (err: any) {
      res.status(502).json({
        success: false,
        error: err?.message || 'Cloudinary cleanup request failed.',
        code: 'CLOUDINARY_CLEANUP_FAILED',
      });
    }
  });

  // 4. Authenticated Coursework / Branding Upload Proxy (for src/lib/cloudinary.ts & brandingService.ts)
  const ALLOWED_UPLOAD_MIME_PREFIXES = [
    'data:image/png;base64,',
    'data:image/jpeg;base64,',
    'data:image/jpg;base64,',
    'data:image/webp;base64,',
    'data:image/gif;base64,',
    'data:application/pdf;base64,',
    'data:audio/webm',
    'data:audio/ogg',
    'data:audio/mpeg',
    'data:audio/mp4',
    'data:audio/wav',
    'data:application/msword;base64,',
    'data:application/vnd.openxmlformats-officedocument.',
    'data:application/vnd.ms-powerpoint;base64,',
    'data:application/vnd.ms-excel;base64,',
    'data:text/plain;base64,',
    'data:application/zip;base64,',
  ];

  const STUDENT_ALLOWED_UPLOAD_FOLDERS = new Set([
    'awkum_classhub/submissions',
    'awkum_classhub/qa_attachments',
    'awkum_classhub/uploads',
  ]);
  const STAFF_ALLOWED_UPLOAD_FOLDERS = new Set([
    ...STUDENT_ALLOWED_UPLOAD_FOLDERS,
    'awkum_classhub/assignments',
    'awkum_classhub/documents',
    'awkum_classhub/voice_instructions',
  ]);
  const ADMIN_ONLY_BRANDING_FOLDERS = new Set([
    'awkum_classhub/branding',
    'awkum_classhub/branding/logos',
    'awkum_classhub/branding/pwa_icons',
    'awkum_classhub/branding/bottom',
  ]);

  const validateUploadMagicBytes = (mimePrefix: string, base64Body: string): boolean => {
    const sampleBuf = Buffer.from(base64Body.slice(0, 128), 'base64');
    if (sampleBuf.length < 4) return false;
    const b0 = sampleBuf[0];
    const b1 = sampleBuf[1];
    const b2 = sampleBuf[2];
    const b3 = sampleBuf[3];

    if (mimePrefix.startsWith('data:image/png')) {
      return b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47;
    }
    if (mimePrefix.startsWith('data:image/jpeg') || mimePrefix.startsWith('data:image/jpg')) {
      return b0 === 0xff && b1 === 0xd8 && b2 === 0xff;
    }
    if (mimePrefix.startsWith('data:image/gif')) {
      return b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38;
    }
    if (mimePrefix.startsWith('data:image/webp')) {
      return (
        sampleBuf.length >= 12 &&
        sampleBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        sampleBuf.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }
    if (mimePrefix.startsWith('data:application/pdf')) {
      return sampleBuf.subarray(0, 4).toString('ascii') === '%PDF';
    }
    if (
      mimePrefix.startsWith('data:application/zip') ||
      mimePrefix.startsWith('data:application/vnd.openxmlformats-officedocument.')
    ) {
      return b0 === 0x50 && b1 === 0x4b && (b2 === 0x03 || b2 === 0x05 || b2 === 0x07);
    }
    if (
      mimePrefix.startsWith('data:application/msword') ||
      mimePrefix.startsWith('data:application/vnd.ms-powerpoint') ||
      mimePrefix.startsWith('data:application/vnd.ms-excel')
    ) {
      return b0 === 0xd0 && b1 === 0xcf && b2 === 0x11 && b3 === 0xe0;
    }
    if (mimePrefix.startsWith('data:audio/wav')) {
      return sampleBuf.subarray(0, 4).toString('ascii') === 'RIFF';
    }
    if (mimePrefix.startsWith('data:audio/ogg')) {
      return sampleBuf.subarray(0, 4).toString('ascii') === 'OggS';
    }
    if (mimePrefix.startsWith('data:audio/webm')) {
      return b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3;
    }
    if (mimePrefix.startsWith('data:audio/mpeg')) {
      return (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) || (b0 === 0xff && (b1 & 0xe0) === 0xe0);
    }
    if (mimePrefix.startsWith('data:audio/mp4')) {
      return sampleBuf.length >= 8 && sampleBuf.subarray(4, 8).toString('ascii') === 'ftyp';
    }
    if (mimePrefix.startsWith('data:text/plain')) {
      const sampleText = sampleBuf.toString('utf8').toLowerCase();
      return !sampleBuf.includes(0x00) && !sampleText.includes('<script') && !sampleText.includes('<svg');
    }
    return false;
  };

  app.post(
    '/api/upload',
    createRateLimiter(15 * 60 * 1000, 60),
    uploadBodyParser,
    async (req: Request, res: Response) => {
      const caller = await authenticate(req);
      if (!caller) {
        res.status(401).json({
          error: 'Authentication required to upload files.',
          code: 'UNAUTHENTICATED',
        });
        return;
      }

      const callerProfile = await loadUser(caller.uid, caller.email, caller.idToken);
      if (callerProfile?.status === 'suspended') {
        res.status(403).json({
          error: 'Suspended accounts cannot upload files.',
          code: 'ACCOUNT_SUSPENDED',
        });
        return;
      }

      const { fileData, fileName, folder } = req.body || {};
      if (typeof fileData !== 'string' || !fileData.startsWith('data:')) {
        res.status(400).json({ error: 'Valid fileData data URI is required.' });
        return;
      }

      const commaIdx = fileData.indexOf(',');
      if (commaIdx <= 0 || commaIdx > 160) {
        res.status(400).json({ error: 'Malformed base64 data URI.', code: 'INVALID_DATA_URI' });
        return;
      }

      const lowerHeader = fileData.slice(0, commaIdx + 1).toLowerCase();
      const matchedPrefix = ALLOWED_UPLOAD_MIME_PREFIXES.find((prefix) =>
        lowerHeader.startsWith(prefix)
      );
      if (!matchedPrefix) {
        res.status(400).json({
          error: 'Unsupported file format. Please upload PDF, image, audio, text, or Office files.',
          code: 'UNSUPPORTED_FILE_TYPE',
        });
        return;
      }

      const base64Payload = fileData.slice(commaIdx + 1).trim();
      if (!validateUploadMagicBytes(matchedPrefix, base64Payload)) {
        res.status(400).json({
          error: 'Uploaded file content does not match its declared file format.',
          code: 'INVALID_FILE_SIGNATURE',
        });
        return;
      }

      const requestedFolder =
        typeof folder === 'string' && folder.trim() ? folder.trim().replace(/^\/+|\/+$/g, '') : 'awkum_classhub/uploads';
      if (!/^[a-zA-Z0-9/_-]{1,120}$/.test(requestedFolder) || requestedFolder.includes('..')) {
        res.status(400).json({ error: 'Invalid upload destination folder.', code: 'INVALID_FOLDER' });
        return;
      }

      const callerRoles = Array.isArray(callerProfile?.roles)
        ? callerProfile.roles.map((r) => String(r).toLowerCase())
        : [];
      const primaryRole = String(callerProfile?.role || 'student').toLowerCase();
      if (primaryRole && !callerRoles.includes(primaryRole)) callerRoles.push(primaryRole);

      const isMasterAdmin =
        normalizeEmailKey(caller.email) === 'hasnainbuilds724656@gmail.com' ||
        callerRoles.includes('master_admin') ||
        callerRoles.includes('admin');
      const isActiveTeacher =
        callerRoles.includes('teacher') &&
        String(callerProfile?.teacherStatus || '').toLowerCase() !== 'revoked' &&
        String(callerProfile?.teacherStatus || '').toLowerCase() !== 'registration_pending_verification';
      const isActiveRep =
        ((Boolean(callerProfile?.isCR) || String(callerProfile?.crStatus || '').toLowerCase() === 'active' || callerRoles.includes('cr')) &&
          String(callerProfile?.crStatus || '').toLowerCase() !== 'revoked') ||
        ((Boolean(callerProfile?.isGR) || String(callerProfile?.grStatus || '').toLowerCase() === 'active' || callerRoles.includes('gr')) &&
          String(callerProfile?.grStatus || '').toLowerCase() !== 'revoked');

      if (ADMIN_ONLY_BRANDING_FOLDERS.has(requestedFolder)) {
        if (!isMasterAdmin) {
          res.status(403).json({
            error: 'Only Master Admin can upload institutional branding assets.',
            code: 'FORBIDDEN_FOLDER',
          });
          return;
        }
      } else if (STAFF_ALLOWED_UPLOAD_FOLDERS.has(requestedFolder)) {
        if (!STUDENT_ALLOWED_UPLOAD_FOLDERS.has(requestedFolder) && !isMasterAdmin && !isActiveTeacher && !isActiveRep) {
          res.status(403).json({
            error: 'Only authorized Teachers, Representatives, or Admins can upload to this coursework folder.',
            code: 'FORBIDDEN_FOLDER',
          });
          return;
        }
      } else {
        res.status(403).json({
          error: 'Upload destination folder is not allowed.',
          code: 'FORBIDDEN_FOLDER',
        });
        return;
      }

      const cfg = getCloudinaryServerConfig();
      if (!cfg.configured) {
        res.status(503).json({
          error: 'Cloudinary server credentials are not configured.',
          code: 'CLOUDINARY_NOT_CONFIGURED',
        });
        return;
      }

      const explicitResourceType: 'image' | 'video' | 'raw' = matchedPrefix.startsWith('data:image/')
        ? 'image'
        : matchedPrefix.startsWith('data:audio/')
          ? 'video'
          : 'raw';

      try {
        configureCloudinarySdk(cfg);
        const uploaded = await cloudinary.uploader.upload(fileData, {
          folder: requestedFolder,
          resource_type: explicitResourceType,
          use_filename: Boolean(fileName),
          unique_filename: true,
        });
        res.json({
          success: true,
          url: uploaded.url,
          secureUrl: uploaded.secure_url,
          publicId: uploaded.public_id,
          format: uploaded.format,
          bytes: uploaded.bytes,
          originalFilename: fileName || uploaded.original_filename || '',
        });
      } catch (err: any) {
        res.status(502).json({
          error: err?.message || 'Cloudinary upload operation failed.',
        });
      }
    }
  );

  // 5. Protected Master Admin System Data Reset (Danger Zone)
  app.use(
    '/api/admin/system-reset',
    createSystemResetRouter({
      authenticate,
      db: options.systemResetDbOverride || createServerResetDbAdapter(),
      now: options.systemResetNowOverride,
    })
  );

  // 6. Multi-Subject Teaching Invitations, Transactional Redemption & Assignment Lifecycle
  const invitationDeps = {
    authenticate,
    db: invitationDb,
    now: options.teacherInvitationNowOverride,
    onTeacherAssignmentChanged: async (event: {
      action: 'redeemed' | 'revoked' | 'reactivated';
      teacherUid: string | null;
      teacherEmail: string | null;
      assignedClass?: string | null;
      sectionId?: string | null;
      idToken: string;
    }) => {
      await scheduleNotificationController
        .regeneratePlansForTeacherChange({
          teacherUid: event.teacherUid,
          teacherEmail: event.teacherEmail,
          idToken: event.idToken,
        })
        .catch(() => {});
    },
  };
  app.use('/api/teacher-invitations', createTeacherInvitationRouter(invitationDeps));
  app.use('/api/teacher', createTeacherPortalRouter(invitationDeps));
  app.use('/api/admin', createAdminSubjectAssignmentRouter(invitationDeps));

  // 7. Permanent Subject & Class/Section Cascade Deletion (Master Admin + Recent Re-Auth)
  app.use(
    '/api/admin/academic',
    createAcademicDeletionRouter({
      authenticate,
      db: options.academicDeletionDbOverride || createServerResetDbAdapter(),
      deleteAuthUser:
        options.academicDeletionAuthDeleteOverride ||
        (async (uid: string) => {
          if (!uid || uid.startsWith('uid_') || uid.includes('@')) return;
          await adminAuth.deleteUser(uid);
        }),
      now: options.academicDeletionNowOverride,
      onAcademicStructureDeleted: async (event) => {
        await scheduleNotificationController
          .purgePlansForDeletedScope({
            type: event.type,
            classId: event.classId,
            sectionId: event.sectionId,
            assignedClass: event.assignedClass,
            affectedTeacherUids: event.affectedTeacherUids,
            idToken: event.idToken,
          })
          .catch(() => {});
      },
    })
  );

  // 8a. Admin-Owned Institutional Academic Calendar (Holidays, Closures, Semester Dates & Working Days)
  // Mounted before `/api/academic` so `/api/academic/calendar/*` matches first.
  app.use(
    '/api/academic/calendar',
    createAcademicCalendarRouter({
      authenticate,
      db: options.academicCalendarDbOverride || options.notificationDbOverride || invitationDb,
      now: options.academicCalendarNowOverride || options.notificationNowOverride,
      onCalendarMutated: async (event) => {
        scheduleNotificationController.invalidateMetadataCache();
        await scheduleNotificationController
          .regeneratePlansForCalendarChange({
            scope: event.scope,
            startDate: event.startDate,
            endDate: event.endDate,
            classId: event.classId,
            sectionId: event.sectionId,
            idToken: event.idToken,
          })
          .catch(() => {});
      },
    })
  );

  // 8. Academic Structure Management (Classes -> Sections -> Students, Section CR, Subject Catalogue & Offerings)
  app.use(
    '/api/academic',
    createAcademicStructureRouter({
      authenticate,
      db: options.academicStructureDbOverride || invitationDb,
      now: options.academicStructureNowOverride,
      onSectionMembershipChanged: async ({ sectionLabels, idToken }) => {
        scheduleNotificationController.invalidateMetadataCache();
        for (const label of sectionLabels) {
          await scheduleNotificationController
            .syncSectionRecipientIndex(label, idToken)
            .catch(() => {});
        }
      },
    })
  );

  // 9. Quiz & Assessment Management System (Teacher Ownership, Temporary Student Assistants, Finalization & Exports)
  app.use(
    '/api/quizzes',
    createQuizRouter({
      authenticate,
      db: options.quizDbOverride || invitationDb,
      now: options.quizNowOverride,
    })
  );

  // 10. Smart Live Attendance, Temporary Assistant Delegation & Trusted Teacher WhatsApp Share System
  app.use(
    '/api/attendance',
    createSmartAttendanceRouter({
      authenticate,
      db: options.attendanceDbOverride || invitationDb,
      now: options.attendanceNowOverride,
    })
  );

  // 11. Teacher Class Cancellation, Controlled Restoration & Real-Time Student Notification Outbox
  app.use(
    '/api/class-cancellations',
    createClassCancellationRouter({
      authenticate,
      db: options.classCancellationDbOverride || invitationDb,
      now: options.classCancellationNowOverride,
      notificationChunkSize: options.classCancellationChunkSize,
      onBeforeNotificationWrite: options.classCancellationOnBeforeNotificationWrite,
      onScheduleExceptionChanged: async (event) => {
        await scheduleNotificationController
          .regeneratePlansForScheduleException({
            classId: event.classId,
            sectionId: event.sectionId,
            occurrenceDate: event.occurrenceDate,
            teacherUid: event.teacherUid,
            idToken: event.idToken,
          })
          .catch(() => {});
      },
    })
  );

  // 12. PWA Web Push Subscription, Preferences & RBAC Broadcast Dispatch
  app.use(
    '/api/push',
    createPushNotificationRouter({
      authenticate,
      db: options.notificationDbOverride || invitationDb,
      sendNotificationFn: options.pushSendOverride,
      onSubscriptionChanged: async ({ uid, idToken }) => {
        await scheduleNotificationController
          .syncUserPushStateInSectionIndex(uid, idToken)
          .catch(() => {});
      },
    })
  );

  // 13. Unified Notification Fan-Out & Automated Asia/Karachi (PKT) Schedule Reminder Engine
  app.use('/api/notifications', scheduleNotificationController.router);

  if (localBackgroundTickerEnabled && adminDb) {
    scheduleNotificationController.startBackgroundTicker(60_000);
  }

  // 14. Dynamic PWA Web App Manifest, Safe-Zone Branding Icons & Master Admin Cache Refresh
  const pwaStaticAssetDir =
    process.env.NODE_ENV === 'production' && fs.existsSync(path.resolve(__dirname, 'dist'))
      ? path.resolve(__dirname, 'dist')
      : path.resolve(__dirname, 'public');

  const defaultReadBrandingDoc = async (): Promise<BrandingDocumentRecord | null> => {
    try {
      if (adminDb) {
        const snap = await adminDb.collection('config').doc('branding').get();
        if (snap.exists) {
          return (snap.data() || null) as BrandingDocumentRecord | null;
        }
      }
    } catch {
      // Fall back to public Firestore REST read for config/branding
    }

    try {
      const restUrl = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/config/branding`;
      const res = await fetch(restUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return null;
      const json = await res.json();
      return decodeFirestoreDoc(json) as BrandingDocumentRecord | null;
    } catch {
      return null;
    }
  };

  const pwaBrandingController = createPwaBrandingController({
    authenticate,
    isMasterAdmin: async (caller) => {
      if (normalizeEmailKey(caller.email) === 'hasnainbuilds724656@gmail.com') {
        return true;
      }
      const callerProfile = await loadUser(caller.uid, caller.email, caller.idToken);
      const roles = Array.isArray(callerProfile?.roles)
        ? callerProfile.roles.map((r) => String(r).toLowerCase())
        : [];
      const primaryRole = String(callerProfile?.role || '').toLowerCase();
      return (
        primaryRole === 'master_admin' ||
        primaryRole === 'admin' ||
        roles.includes('master_admin') ||
        roles.includes('admin')
      );
    },
    readBrandingDoc: options.brandingDocReaderOverride || defaultReadBrandingDoc,
    staticAssetDir: pwaStaticAssetDir,
    remoteFetch: options.brandingIconFetchOverride,
  });

  app.use(pwaBrandingController.router);

  // Real-time Firestore listener so EVERY Cloud Run instance updates its live PWA manifest
  // and icon buffer cache within milliseconds whenever Master Admin publishes a new icon.
  if (adminDb && !options.brandingDocReaderOverride && !options.skipVite) {
    try {
      adminDb
        .collection('config')
        .doc('branding')
        .onSnapshot(
          (snap) => {
            pwaBrandingController.updateFromRealtimeDoc(
              snap.exists ? ((snap.data() || null) as BrandingDocumentRecord | null) : null
            );
          },
          (err) => {
            console.warn('[PWA Branding] Realtime Firestore listener notice:', err?.message || err);
          }
        );
    } catch (err: any) {
      console.warn('[PWA Branding] Could not attach realtime listener:', err?.message || err);
    }
  }

  // Ensure unmatched /api/* routes return JSON 404 instead of SPA HTML fallback
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (!options.skipVite) {
    if (process.env.NODE_ENV === 'production') {
      const distDir = path.resolve(__dirname, 'dist');
      const indexHtmlPath = path.resolve(distDir, 'index.html');
      const rawIndexHtml = fs.existsSync(indexHtmlPath)
        ? fs.readFileSync(indexHtmlPath, 'utf8')
        : '';

      app.get('/sw.js', (_req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Service-Worker-Allowed', '/');
        res.sendFile(path.resolve(distDir, 'sw.js'));
      });
      app.use(express.static(distDir, { index: false }));
      app.get('*', async (_req: Request, res: Response) => {
        if (!rawIndexHtml) {
          res.sendFile(indexHtmlPath);
          return;
        }
        try {
          const doc = await pwaBrandingController.getBrandingDocFresh(false);
          const html = injectBrandingIntoHtml(rawIndexHtml, doc);
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
          res.status(200).send(html);
        } catch {
          res.sendFile(indexHtmlPath);
        }
      });
    } else {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          hmr: false,
        },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    }
  }

  // Sanitized error handler
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[Server Error]', err?.message || 'Unexpected internal error');
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error.' });
    }
  });

  return app;
}

const isMainModule =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  if (adminRuntimeConfig.isProduction && adminRuntimeConfig.useAdminFirestore && (adminInitError || !adminDb)) {
    console.error(
      '[AWKUM ClassHub] FATAL: Firebase Admin Firestore ADC initialization failed on Cloud Run. Refusing to start without Admin Firestore access.'
    );
    process.exit(1);
  }
  const port = Number(process.env.PORT) || 3000;
  createServerApp()
    .then((app) => {
      app.listen(port, '0.0.0.0', () => {
        console.log(
          `[AWKUM ClassHub] Server listening on http://0.0.0.0:${port} (firestore=${adminDb ? 'admin_sdk' : 'rest_fallback'}, source=${adminRuntimeConfig.credentialSource}, ticker=${shouldStartLocalBackgroundTicker(process.env) ? 'local_60s' : 'external_scheduler'})`
        );
      });
    })
    .catch((err) => {
      console.error('[AWKUM ClassHub] Fatal startup failure:', err?.message || err);
      process.exit(1);
    });
}
