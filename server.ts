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
import { isMasterAdminEmailPolicy } from './src/lib/systemResetPolicy';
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
import {
  createScheduleNotificationController,
  sanitizeSchedulerError,
} from './src/server/scheduleNotificationHandler';
import {
  evaluateMasterAdminAuthorization,
  evaluateMasterAdminBootstrapProvisioning,
  logSanitizedServerError,
  sendSanitizedApiError,
} from './src/server/masterAdminAuth';
import { createAcademicCalendarRouter } from './src/server/academicCalendarHandler';
import {
  BrandingDocumentRecord,
  createPwaBrandingController,
  injectBrandingIntoHtml,
} from './src/server/pwaBrandingHandler';
import {
  DEVELOPER_PROFILE_COLLECTION,
  DEVELOPER_PROFILE_DOC_ID,
  parsePublicTeamProjection,
  validateAndSanitizeDeveloperProfile,
} from './src/lib/developerProfilePolicy';
import { validateUploadDataUri } from './src/server/uploadValidation';
import {
  DeveloperTeamDbAdapter,
  createDeveloperTeamRouter,
  resolveAuthoritativePublicTeamProjection,
} from './src/server/developerTeamHandler';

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
      String(env.CLOUD_RUN_JOB || '').trim() ||
      String(env.CLOUD_RUN_EXECUTION || '').trim()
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
        env.VITE_FIREBASE_PROJECT_ID ||
        FIREBASE_CONFIG.projectId ||
        env.GOOGLE_CLOUD_PROJECT ||
        env.GCLOUD_PROJECT ||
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

export type AdminFirestoreConnectivityStatus =
  | 'verified'
  | 'permission_denied'
  | 'unavailable'
  | 'resource_exhausted'
  | 'deadline_exceeded'
  | 'unauthenticated'
  | 'not_configured'
  | 'error';

export interface AdminFirestoreErrorRecord {
  status: Exclude<AdminFirestoreConnectivityStatus, 'verified' | 'not_configured'>;
  firebaseErrorCode: string;
  rawErrorCode: string | number | null;
  operation: string;
  collection: string;
  message: string;
  fallbackToCallerRest: boolean;
  correlationId?: string;
  durationMs?: number;
  at: string;
}

export interface AdminFirestoreStructuredLog {
  component: 'firestore_admin';
  severity: 'ERROR' | 'WARNING';
  event: 'admin_firestore_operation_failed' | 'admin_firestore_fallback_activated';
  correlationId: string;
  operation: string;
  collection: string;
  status: Exclude<AdminFirestoreConnectivityStatus, 'verified' | 'not_configured'>;
  firebaseErrorCode: string;
  rawErrorCode: string | number | null;
  fallbackUsed: 'none' | 'caller_rest';
  durationMs: number;
  cloudRunRevision: string | null;
  cloudRunService: string | null;
  projectId: string;
  credentialSource: FirebaseAdminRuntimeConfig['credentialSource'];
  cloudRunDetected: boolean;
  isProduction: boolean;
  message: string;
  timestamp: string;
}

export class AdminFirestoreAccessError extends Error {
  readonly isAdminFirestoreError = true;
  readonly status: Exclude<AdminFirestoreConnectivityStatus, 'verified' | 'not_configured'>;
  readonly firebaseErrorCode: string;
  readonly rawErrorCode: string | number | null;
  readonly statusCode: number;
  readonly code: string;
  readonly correlationId: string;
  readonly operation: string;
  readonly collection: string;
  readonly durationMs: number;

  constructor(params: {
    status: Exclude<AdminFirestoreConnectivityStatus, 'verified' | 'not_configured'>;
    firebaseErrorCode: string;
    rawErrorCode: string | number | null;
    correlationId: string;
    operation: string;
    collection: string;
    durationMs: number;
    message: string;
  }) {
    super(params.message);
    this.name = 'AdminFirestoreAccessError';
    this.status = params.status;
    this.firebaseErrorCode = params.firebaseErrorCode;
    this.rawErrorCode = params.rawErrorCode;
    this.correlationId = params.correlationId;
    this.operation = params.operation;
    this.collection = params.collection;
    this.durationMs = params.durationMs;

    if (params.status === 'permission_denied' || params.status === 'unauthenticated') {
      this.statusCode = 503;
      this.code = 'ADMIN_FIRESTORE_PERMISSION_DENIED';
    } else if (params.status === 'deadline_exceeded') {
      this.statusCode = 504;
      this.code = 'FIRESTORE_TIMEOUT';
    } else if (params.status === 'resource_exhausted') {
      this.statusCode = 503;
      this.code = 'FIRESTORE_QUOTA_EXHAUSTED';
    } else if (params.status === 'unavailable') {
      this.statusCode = 503;
      this.code = 'FIRESTORE_UNAVAILABLE';
    } else {
      this.statusCode = 500;
      this.code = 'ADMIN_FIRESTORE_ERROR';
    }
  }
}

export interface AdminFirestoreVerificationResult {
  sdkInitialized: boolean;
  firestoreConnected: boolean;
  firestoreHealthy: boolean;
  status: AdminFirestoreConnectivityStatus;
  firebaseErrorCode: string | null;
  rawErrorCode: string | number | null;
  message: string | null;
  latencyMs: number;
  checkedAt: string;
  schedulerRuntimeState?: Record<string, any> | null;
}

function sanitizeAdminDiagnosticText(raw: string): string {
  return String(raw || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .slice(0, 260);
}

export function classifyAdminFirestoreError(err: unknown): {
  status: Exclude<AdminFirestoreConnectivityStatus, 'verified' | 'not_configured'>;
  firebaseErrorCode: string;
  rawErrorCode: string | number | null;
  message: string;
} {
  const sanitized = sanitizeSchedulerError(err);
  const code = sanitized.firebaseErrorCode || sanitized.code || 'INTERNAL';
  let status: Exclude<AdminFirestoreConnectivityStatus, 'verified' | 'not_configured'> = 'error';
  if (code === 'PERMISSION_DENIED') {
    status = 'permission_denied';
  } else if (code === 'UNAVAILABLE') {
    status = 'unavailable';
  } else if (code === 'RESOURCE_EXHAUSTED') {
    status = 'resource_exhausted';
  } else if (code === 'DEADLINE_EXCEEDED') {
    status = 'deadline_exceeded';
  } else if (code === 'UNAUTHENTICATED') {
    status = 'unauthenticated';
  }
  return {
    status,
    firebaseErrorCode: code,
    rawErrorCode: sanitized.rawErrorCode,
    message: sanitizeAdminDiagnosticText(sanitized.message),
  };
}

export async function withAdminFirestoreTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  operation: string
): Promise<T> {
  const effectiveTimeoutMs = Math.max(50, Math.min(30_000, Math.floor(timeoutMs || 8000)));
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          Object.assign(
            new Error(
              `Firestore Admin SDK ${operation} timed out after ${effectiveTimeoutMs}ms (DEADLINE_EXCEEDED).`
            ),
            { code: 4, name: 'DeadlineExceededError' }
          )
        );
      }, effectiveTimeoutMs);
    });
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const ADMIN_WRITE_OPERATIONS = new Set([
  'setDoc',
  'patchDoc',
  'addDoc',
  'deleteDoc',
  'runTransaction',
]);

let lastAdminFirestoreError: AdminFirestoreErrorRecord | null = null;
let lastAdminFirestoreVerifiedAt: string | null = null;
let lastAdminFallbackAt: string | null = null;
let adminFallbackActive = false;

function recordAdminFirestoreSuccess(kind: 'read' | 'write'): void {
  lastAdminFirestoreVerifiedAt = new Date().toISOString();
  if (kind === 'write') {
    adminFallbackActive = false;
  }
  if (!lastAdminFirestoreError) return;
  const code = lastAdminFirestoreError.firebaseErrorCode;
  const isTransient =
    code === 'UNAVAILABLE' || code === 'RESOURCE_EXHAUSTED' || code === 'DEADLINE_EXCEEDED';
  if (isTransient || kind === 'write' || !ADMIN_WRITE_OPERATIONS.has(lastAdminFirestoreError.operation)) {
    lastAdminFirestoreError = null;
  }
}

function recordAdminFirestoreError(
  operation: string,
  collection: string,
  err: unknown,
  fallbackToCallerRest: boolean,
  telemetry?: {
    correlationId?: string;
    durationMs?: number;
    onLog?: (entry: AdminFirestoreStructuredLog) => void;
    updateGlobalState?: boolean;
  }
): AdminFirestoreErrorRecord {
  const classified = classifyAdminFirestoreError(err);
  const correlationId = telemetry?.correlationId || `adm_${crypto.randomBytes(4).toString('hex')}`;
  const durationMs = Math.max(0, Math.round(telemetry?.durationMs ?? 0));
  const at = new Date().toISOString();
  const record: AdminFirestoreErrorRecord = {
    status: classified.status,
    firebaseErrorCode: classified.firebaseErrorCode,
    rawErrorCode: classified.rawErrorCode,
    operation,
    collection,
    message: classified.message,
    fallbackToCallerRest,
    correlationId,
    durationMs,
    at,
  };
  if (telemetry?.updateGlobalState !== false) {
    lastAdminFirestoreError = record;
    if (fallbackToCallerRest) {
      adminFallbackActive = true;
      lastAdminFallbackAt = at;
    }
  }

  const logPayload: AdminFirestoreStructuredLog = {
    component: 'firestore_admin',
    severity:
      fallbackToCallerRest || classified.status === 'permission_denied' || adminRuntimeConfig.isProduction
        ? 'ERROR'
        : 'WARNING',
    event: fallbackToCallerRest
      ? 'admin_firestore_fallback_activated'
      : 'admin_firestore_operation_failed',
    correlationId,
    operation,
    collection,
    status: classified.status,
    firebaseErrorCode: classified.firebaseErrorCode,
    rawErrorCode: classified.rawErrorCode,
    fallbackUsed: fallbackToCallerRest ? 'caller_rest' : 'none',
    durationMs,
    cloudRunRevision: process.env.K_REVISION || null,
    cloudRunService: process.env.K_SERVICE || null,
    projectId: PROJECT_ID,
    credentialSource: adminRuntimeConfig.credentialSource,
    cloudRunDetected: adminRuntimeConfig.isCloudRun,
    isProduction: adminRuntimeConfig.isProduction,
    message: classified.message,
    timestamp: at,
  };

  if (telemetry?.onLog) {
    try {
      telemetry.onLog(logPayload);
    } catch {
      // Never allow telemetry sink errors to mask DB error reporting
    }
  }

  if (process.env.NODE_ENV !== 'test') {
    if (logPayload.severity === 'ERROR') {
      console.error(JSON.stringify(logPayload));
    } else {
      console.warn(JSON.stringify(logPayload));
    }
  }
  return record;
}

export async function verifyAdminFirestoreConnectivity(params: {
  firestoreDb?: FirebaseAdminFirestore | null;
  probeFn?: () => Promise<Record<string, any> | null>;
  sdkInitialized?: boolean;
  initError?: string | null;
  timeoutMs?: number;
  nowFn?: () => number;
}): Promise<AdminFirestoreVerificationResult> {
  const nowFn = params.nowFn || (() => Date.now());
  const timeoutMs = Math.max(200, Math.min(10_000, params.timeoutMs ?? 4000));
  const startedMs = nowFn();
  const checkedAt = new Date(startedMs).toISOString();
  const sdkInitialized = params.sdkInitialized ?? !adminInitError;

  if (!sdkInitialized) {
    return {
      sdkInitialized: false,
      firestoreConnected: false,
      firestoreHealthy: false,
      status: 'error',
      firebaseErrorCode: 'SDK_INIT_FAILED',
      rawErrorCode: null,
      message: sanitizeSchedulerError(new Error(params.initError || 'Firebase Admin SDK initialization failed.')).message,
      latencyMs: Math.max(0, nowFn() - startedMs),
      checkedAt,
    };
  }

  if (!params.probeFn && !params.firestoreDb) {
    return {
      sdkInitialized,
      firestoreConnected: false,
      firestoreHealthy: false,
      status: 'not_configured',
      firebaseErrorCode: null,
      rawErrorCode: null,
      message: null,
      latencyMs: Math.max(0, nowFn() - startedMs),
      checkedAt,
    };
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const runProbe = async (): Promise<Record<string, any> | null> => {
      if (params.probeFn) {
        return params.probeFn();
      }
      const snap = await params.firestoreDb!
        .collection('notificationSchedulerState')
        .doc('runtime')
        .get();
      return snap.exists ? ((snap.data() || null) as Record<string, any> | null) : null;
    };

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeoutErr = Object.assign(
          new Error(`Firestore Admin SDK connectivity probe timed out after ${timeoutMs}ms (DEADLINE_EXCEEDED).`),
          { code: 4, name: 'DeadlineExceededError' }
        );
        reject(timeoutErr);
      }, timeoutMs);
    });

    const schedulerRuntimeState = await Promise.race([runProbe(), timeoutPromise]);
    return {
      sdkInitialized: true,
      firestoreConnected: true,
      firestoreHealthy: true,
      status: 'verified',
      firebaseErrorCode: null,
      rawErrorCode: null,
      message: null,
      latencyMs: Math.max(0, nowFn() - startedMs),
      checkedAt,
      schedulerRuntimeState,
    };
  } catch (err) {
    const classified = classifyAdminFirestoreError(err);
    return {
      sdkInitialized: true,
      firestoreConnected: false,
      firestoreHealthy: false,
      status: classified.status,
      firebaseErrorCode: classified.firebaseErrorCode,
      rawErrorCode: classified.rawErrorCode,
      message: classified.message,
      latencyMs: Math.max(0, nowFn() - startedMs),
      checkedAt,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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
    const startedMs = Date.now();
    try {
      const snap = await withAdminFirestoreTimeout(
        adminDb.collection(collectionName).doc(docId).get(),
        8000,
        'getDoc'
      );
      recordAdminFirestoreSuccess('read');
      return snap.exists ? (snap.data() as Record<string, any>) : null;
    } catch (err: any) {
      recordAdminFirestoreError('getDoc', collectionName, err, Boolean(callerIdToken), {
        durationMs: Date.now() - startedMs,
      });
      if (!callerIdToken) {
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
    const startedMs = Date.now();
    try {
      const snap = await withAdminFirestoreTimeout(
        adminDb.collection('subjects').limit(200).get(),
        8000,
        'listDocs'
      );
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
      recordAdminFirestoreSuccess('read');
      return items;
    } catch (err) {
      recordAdminFirestoreError('listDocs', 'subjects', err, Boolean(callerIdToken), {
        durationMs: Date.now() - startedMs,
      });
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
    const startedMs = Date.now();
    try {
      const snap = await withAdminFirestoreTimeout(
        adminDb.collection(collectionName).limit(pageSize).get(),
        8000,
        'listDocs'
      );
      recordAdminFirestoreSuccess('read');
      return snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> }));
    } catch (err) {
      recordAdminFirestoreError('listDocs', collectionName, err, Boolean(callerIdToken), {
        durationMs: Date.now() - startedMs,
      });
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

interface ServerDbAdapterOptions {
  adminDbOverride?: FirebaseAdminFirestore | null;
  opTimeoutMs?: number;
  allowCallerRestFallbackOnAdminError?: boolean;
  allowTransactionRestFallback?: boolean;
  restFetch?: typeof fetch;
  onAdminLog?: (entry: AdminFirestoreStructuredLog) => void;
  updateGlobalState?: boolean;
  onStateChange?: (event: {
    type: 'success' | 'error';
    kind?: 'read' | 'write';
    record?: AdminFirestoreErrorRecord;
    at: string;
  }) => void;
}

function createServerResetDbAdapter(adapterOptions: ServerDbAdapterOptions = {}): SystemResetDbAdapter {
  const effectiveAdminDb =
    adapterOptions.adminDbOverride !== undefined ? adapterOptions.adminDbOverride : adminDb;
  const opTimeoutMs = adapterOptions.opTimeoutMs ?? 8000;
  const allowRestFallbackOnAdminError = adapterOptions.allowCallerRestFallbackOnAdminError === true;
  const restFetch = adapterOptions.restFetch || fetch;
  const updateGlobalState = adapterOptions.updateGlobalState ?? adapterOptions.adminDbOverride === undefined;
  const baseDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    PROJECT_ID
  )}/databases/(default)/documents`;

  const handleAdminSuccess = (kind: 'read' | 'write') => {
    const nowIso = new Date().toISOString();
    if (updateGlobalState) {
      recordAdminFirestoreSuccess(kind);
    }
    adapterOptions.onStateChange?.({ type: 'success', kind, at: nowIso });
  };

  const handleAdminFailure = (
    operation: string,
    collectionName: string,
    err: unknown,
    startedMs: number,
    callerIdToken: string
  ): never | void => {
    const canFallback = allowRestFallbackOnAdminError && Boolean(callerIdToken);
    const correlationId = `adm_${crypto.randomBytes(4).toString('hex')}`;
    const durationMs = Math.max(0, Date.now() - startedMs);
    const record = recordAdminFirestoreError(operation, collectionName, err, canFallback, {
      correlationId,
      durationMs,
      onLog: adapterOptions.onAdminLog,
      updateGlobalState,
    });
    adapterOptions.onStateChange?.({ type: 'error', record, at: record.at });
    if (!canFallback) {
      throw new AdminFirestoreAccessError({
        status: record.status,
        firebaseErrorCode: record.firebaseErrorCode,
        rawErrorCode: record.rawErrorCode,
        correlationId,
        operation,
        collection: collectionName,
        durationMs,
        message: record.message,
      });
    }
  };

  return {
    getDoc: async (collectionName, docId, callerIdToken) => {
      if (!docId) return null;
      if (effectiveAdminDb) {
        const startedMs = Date.now();
        try {
          const snap = await withAdminFirestoreTimeout(
            effectiveAdminDb.collection(collectionName).doc(docId).get(),
            opTimeoutMs,
            'getDoc'
          );
          handleAdminSuccess('read');
          return snap.exists ? (snap.data() as Record<string, any>) : null;
        } catch (err) {
          handleAdminFailure('getDoc', collectionName, err, startedMs, callerIdToken);
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opTimeoutMs);
      try {
        const url = `${baseDocUrl}/${encodeFirestorePathSegments(collectionName)}/${encodeURIComponent(docId)}`;
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (callerIdToken) headers.Authorization = `Bearer ${callerIdToken}`;
        const res = await restFetch(url, { headers, signal: controller.signal });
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
    },
    setDoc: async (collectionName, docId, data, callerIdToken) => {
      if (effectiveAdminDb) {
        const startedMs = Date.now();
        try {
          await withAdminFirestoreTimeout(
            effectiveAdminDb.collection(collectionName).doc(docId).set(data),
            opTimeoutMs,
            'setDoc'
          );
          handleAdminSuccess('write');
          return;
        } catch (err) {
          handleAdminFailure('setDoc', collectionName, err, startedMs, callerIdToken);
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(opTimeoutMs, 12000));
      try {
        const url = `${baseDocUrl}/${encodeFirestorePathSegments(collectionName)}/${encodeURIComponent(docId)}`;
        const res = await restFetch(url, {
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
      if (effectiveAdminDb) {
        const startedMs = Date.now();
        try {
          const runList = async () => {
            const items: Array<{ id: string; data: Record<string, any> }> = [];
            const batchSize = 500;
            let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
            while (items.length < maxDocs) {
              const take = Math.min(batchSize, maxDocs - items.length);
              let query = effectiveAdminDb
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
          };
          const items = await withAdminFirestoreTimeout(runList(), opTimeoutMs, 'listDocs');
          handleAdminSuccess('read');
          return items;
        } catch (err) {
          handleAdminFailure('listDocs', collectionName, err, startedMs, callerIdToken);
        }
      }

      const items: Array<{ id: string; data: Record<string, any> }> = [];
      let pageToken: string | undefined;
      while (items.length < maxDocs) {
        const pageSize = Math.min(300, maxDocs - items.length);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.max(opTimeoutMs, 12000));
        try {
          const params = new URLSearchParams({ pageSize: String(pageSize) });
          if (pageToken) params.set('pageToken', pageToken);
          const url = `${baseDocUrl}/${encodeFirestorePathSegments(collectionName)}?${params.toString()}`;
          const res = await restFetch(url, {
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
      if (effectiveAdminDb) {
        const startedMs = Date.now();
        try {
          await withAdminFirestoreTimeout(
            effectiveAdminDb.collection(collectionName).doc(docId).delete(),
            opTimeoutMs,
            'deleteDoc'
          );
          handleAdminSuccess('write');
          return;
        } catch (err) {
          handleAdminFailure('deleteDoc', collectionName, err, startedMs, callerIdToken);
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(opTimeoutMs, 10000));
      try {
        const url = `${baseDocUrl}/${encodeFirestorePathSegments(collectionName)}/${encodeURIComponent(docId)}`;
        const res = await restFetch(url, {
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
      if (effectiveAdminDb) {
        const startedMs = Date.now();
        try {
          const ref = await withAdminFirestoreTimeout(
            effectiveAdminDb.collection(collectionName).add(data),
            opTimeoutMs,
            'addDoc'
          );
          handleAdminSuccess('write');
          return ref.id;
        } catch (err) {
          handleAdminFailure('addDoc', collectionName, err, startedMs, callerIdToken);
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(opTimeoutMs, 10000));
      try {
        const url = `${baseDocUrl}/${encodeFirestorePathSegments(collectionName)}`;
        const res = await restFetch(url, {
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

function createTeacherInvitationDbAdapter(adapterOptions: ServerDbAdapterOptions = {}): PushDbAdapter {
  const effectiveAdminDb =
    adapterOptions.adminDbOverride !== undefined ? adapterOptions.adminDbOverride : adminDb;
  const opTimeoutMs = adapterOptions.opTimeoutMs ?? 8000;
  const allowRestFallbackOnAdminError = adapterOptions.allowCallerRestFallbackOnAdminError === true;
  const restFetch = adapterOptions.restFetch || fetch;
  const updateGlobalState = adapterOptions.updateGlobalState ?? adapterOptions.adminDbOverride === undefined;
  const resetAdapter = createServerResetDbAdapter(adapterOptions);
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    PROJECT_ID
  )}/databases/(default)/documents`;
  let restTxQueue: Promise<unknown> = Promise.resolve();

  const handleAdminSuccess = (kind: 'read' | 'write') => {
    const nowIso = new Date().toISOString();
    if (updateGlobalState) {
      recordAdminFirestoreSuccess(kind);
    }
    adapterOptions.onStateChange?.({ type: 'success', kind, at: nowIso });
  };

  const handleAdminFailure = (
    operation: string,
    collectionName: string,
    err: unknown,
    startedMs: number,
    callerIdToken: string,
    allowFallbackForOp = true
  ): never | void => {
    const canFallback = allowFallbackForOp && allowRestFallbackOnAdminError && Boolean(callerIdToken);
    const correlationId = `adm_${crypto.randomBytes(4).toString('hex')}`;
    const durationMs = Math.max(0, Date.now() - startedMs);
    const record = recordAdminFirestoreError(operation, collectionName, err, canFallback, {
      correlationId,
      durationMs,
      onLog: adapterOptions.onAdminLog,
      updateGlobalState,
    });
    adapterOptions.onStateChange?.({ type: 'error', record, at: record.at });
    if (!canFallback) {
      throw new AdminFirestoreAccessError({
        status: record.status,
        firebaseErrorCode: record.firebaseErrorCode,
        rawErrorCode: record.rawErrorCode,
        correlationId,
        operation,
        collection: collectionName,
        durationMs,
        message: record.message,
      });
    }
  };

  const fetchDocViaRest = async (
    collectionName: string,
    docId: string,
    callerIdToken: string
  ): Promise<Record<string, any> | null> => {
    if (!docId) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(opTimeoutMs, 10000));
    try {
      const url = `${baseUrl}/${encodeFirestorePathSegments(collectionName)}/${encodeURIComponent(docId)}`;
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (callerIdToken) headers.Authorization = `Bearer ${callerIdToken}`;
      const res = await restFetch(url, { headers, signal: controller.signal });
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

  const fetchDocOptionalToken = async (
    collectionName: string,
    docId: string,
    callerIdToken: string
  ): Promise<Record<string, any> | null> => {
    if (!docId) return null;
    if (effectiveAdminDb) {
      const startedMs = Date.now();
      try {
        const snap = await withAdminFirestoreTimeout(
          effectiveAdminDb.collection(collectionName).doc(docId).get(),
          opTimeoutMs,
          'getDoc'
        );
        handleAdminSuccess('read');
        return snap.exists ? (snap.data() as Record<string, any>) : null;
      } catch (err) {
        handleAdminFailure('getDoc', collectionName, err, startedMs, callerIdToken);
      }
    }
    return fetchDocViaRest(collectionName, docId, callerIdToken);
  };

  const listDocsViaRest = async (
    collectionName: string,
    callerIdToken: string,
    maxDocs = 2500
  ): Promise<Array<{ id: string; data: Record<string, any> }>> => {
    const items: Array<{ id: string; data: Record<string, any> }> = [];
    let pageToken: string | undefined;
    while (items.length < maxDocs) {
      const pageSize = Math.min(300, maxDocs - items.length);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(opTimeoutMs, 12000));
      try {
        const params = new URLSearchParams({ pageSize: String(pageSize) });
        if (pageToken) params.set('pageToken', pageToken);
        const url = `${baseUrl}/${encodeFirestorePathSegments(collectionName)}?${params.toString()}`;
        const res = await restFetch(url, {
          headers: {
            ...(callerIdToken ? { Authorization: `Bearer ${callerIdToken}` } : {}),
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
  };

  const findInvitationByCodeViaRest = async (
    normalizedCode: string,
    callerIdToken: string
  ): Promise<{ id: string; data: Record<string, any> } | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(opTimeoutMs, 10000));
    try {
      const url = `${baseUrl}:runQuery`;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (callerIdToken) headers.Authorization = `Bearer ${callerIdToken}`;
      const res = await restFetch(url, {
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

  const findInvitationByCode = async (
    normalizedCode: string,
    callerIdToken: string
  ): Promise<{ id: string; data: Record<string, any> } | null> => {
    if (!normalizedCode) return null;
    if (effectiveAdminDb) {
      const startedMs = Date.now();
      try {
        const snap = await withAdminFirestoreTimeout(
          effectiveAdminDb
            .collection('subjectInvitations')
            .where('invitationCode', '==', normalizedCode)
            .limit(1)
            .get(),
          opTimeoutMs,
          'findInvitationByCode'
        );
        handleAdminSuccess('read');
        if (snap.empty) return null;
        const first = snap.docs[0];
        return { id: first.id, data: first.data() as Record<string, any> };
      } catch (err) {
        handleAdminFailure('findInvitationByCode', 'subjectInvitations', err, startedMs, callerIdToken);
      }
    }

    return findInvitationByCodeViaRest(normalizedCode, callerIdToken);
  };

  const queryDocsViaRest = async (
    collectionName: string,
    filters: FirestoreFieldFilter[],
    callerIdToken: string,
    maxDocs = 500,
    queryOptions?: FirestoreQueryOptions
  ): Promise<Array<{ id: string; data: Record<string, any> }>> => {
    const cleanCol = encodeFirestorePathSegments(collectionName);
    if (!cleanCol) return [];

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
    const timer = setTimeout(() => controller.abort(), Math.max(opTimeoutMs, 12000));
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (callerIdToken) headers.Authorization = `Bearer ${callerIdToken}`;
      const res = await restFetch(runQueryUrl, {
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

  const queryFirestoreDocs = async (
    collectionName: string,
    filters: FirestoreFieldFilter[],
    callerIdToken: string,
    maxDocs = 500,
    queryOptions?: FirestoreQueryOptions
  ): Promise<Array<{ id: string; data: Record<string, any> }>> => {
    const cleanCol = encodeFirestorePathSegments(collectionName);
    if (!cleanCol) return [];

    if (effectiveAdminDb) {
      const startedMs = Date.now();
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
        let q: FirebaseFirestore.Query = effectiveAdminDb.collection(collectionName);
        for (const f of filters) {
          q = q.where(f.field, opMap[f.op || 'EQUAL'], f.value);
        }
        if (queryOptions?.orderBy?.field) {
          q = q.orderBy(queryOptions.orderBy.field, queryOptions.orderBy.direction === 'desc' ? 'desc' : 'asc');
        }
        const snap = await withAdminFirestoreTimeout(
          maxDocs >= 100_000 ? q.get() : q.limit(maxDocs).get(),
          opTimeoutMs,
          'queryDocs'
        );
        handleAdminSuccess('read');
        return snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> }));
      } catch (err) {
        handleAdminFailure('queryDocs', collectionName, err, startedMs, callerIdToken);
      }
    }

    return queryDocsViaRest(collectionName, filters, callerIdToken, maxDocs, queryOptions);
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
    if (effectiveAdminDb) {
      const startedMs = Date.now();
      try {
        await withAdminFirestoreTimeout(
          effectiveAdminDb.collection(collectionName).doc(docId).set(cleanData, { merge: true }),
          opTimeoutMs,
          'patchDoc'
        );
        handleAdminSuccess('write');
        return;
      } catch (err) {
        handleAdminFailure('patchDoc', collectionName, err, startedMs, callerIdToken);
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(opTimeoutMs, 12000));
    try {
      const params = new URLSearchParams();
      for (const key of Object.keys(cleanData)) {
        params.append('updateMask.fieldPaths', key);
      }
      const url = `${baseUrl}/${encodeFirestorePathSegments(collectionName)}/${encodeURIComponent(
        docId
      )}?${params.toString()}`;
      const res = await restFetch(url, {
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
      const timer = setTimeout(() => controller.abort(), Math.max(opTimeoutMs, 15000));
      try {
        const res = await restFetch(commitUrl, {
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
      if (effectiveAdminDb) {
        const startedMs = Date.now();
        try {
          const txResult = await withAdminFirestoreTimeout(
            effectiveAdminDb.runTransaction(async (firestoreTx) => {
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
                  const ref = effectiveAdminDb.collection(col).doc(docId);
                  const snap = await firestoreTx.get(ref);
                  return snap.exists ? (snap.data() as Record<string, any>) : null;
                },
                listDocs: async (col, maxDocs = 500) => {
                  const q: FirebaseFirestore.Query =
                    maxDocs >= 100_000
                      ? effectiveAdminDb.collection(col)
                      : effectiveAdminDb.collection(col).limit(maxDocs);
                  const snap = await firestoreTx.get(q);
                  return snap.docs.map((d) => ({
                    id: d.id,
                    data: d.data() as Record<string, any>,
                  }));
                },
                queryDocs: async (col, filters, maxDocs = 500, queryOptions?: FirestoreQueryOptions) => {
                  let q: FirebaseFirestore.Query = effectiveAdminDb.collection(col);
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
                  const q = effectiveAdminDb
                    .collection('subjectInvitations')
                    .where('invitationCode', '==', normalizedCode)
                    .limit(1);
                  const snap = await firestoreTx.get(q);
                  if (snap.empty) return null;
                  const first = snap.docs[0];
                  return { id: first.id, data: first.data() as Record<string, any> };
                },
                setDoc: async (col, docId, data) => {
                  const ref = effectiveAdminDb.collection(col).doc(docId);
                  firestoreTx.set(ref, data);
                },
                patchDoc: async (col, docId, partialData) => {
                  const cleanEntries = Object.entries(partialData).filter(([, v]) => v !== undefined);
                  if (cleanEntries.length === 0) return;
                  const ref = effectiveAdminDb.collection(col).doc(docId);
                  firestoreTx.set(ref, Object.fromEntries(cleanEntries), { merge: true });
                },
                addDoc: async (col, data) => {
                  const ref = effectiveAdminDb.collection(col).doc();
                  firestoreTx.set(ref, data);
                  return ref.id;
                },
              };
              return fn(txCtx);
            }),
            Math.max(opTimeoutMs, 15000),
            'runTransaction'
          );
          handleAdminSuccess('write');
          return txResult;
        } catch (err) {
          handleAdminFailure(
            'runTransaction',
            'transaction',
            err,
            startedMs,
            callerIdToken,
            adapterOptions.allowTransactionRestFallback === true
          );
        }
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
            const base = await fetchDocViaRest(col, docId, callerIdToken);
            return applyStagedOverlay(col, docId, base);
          },
          listDocs: async (col, maxDocs = 500) => {
            const cleanCol = normalizeCol(col);
            const rows = await listDocsViaRest(col, callerIdToken, maxDocs);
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
          queryDocs: async (col, filters, maxDocs = 500, queryOptions?: FirestoreQueryOptions) => {
            const cleanCol = normalizeCol(col);
            const rows = await queryDocsViaRest(col, filters, callerIdToken, maxDocs, queryOptions);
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
            return findInvitationByCodeViaRest(code, callerIdToken);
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
  adminFirestoreHealthCheckOverride?: () => Promise<Record<string, any> | null>;
  adminFirestoreHealthTimeoutMs?: number;
  adminDbOverride?: FirebaseAdminFirestore | null;
  adminFirestoreOpTimeoutMs?: number;
  allowCallerRestFallbackOnAdminError?: boolean;
  restFetchOverride?: typeof fetch;
  onAdminFirestoreLogOverride?: (entry: AdminFirestoreStructuredLog) => void;
  pushIndexSyncRetryBaseDelayMs?: number;
  pushIndexSyncMaxRetries?: number;
  isProductionOverride?: boolean;
  developerTeamNowOverride?: () => number;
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

  // Keep global JSON limit tight (1 MB); apply 24 MB body parser strictly to /api/upload (fits 15 MB binary base64 + JSON envelope)
  const uploadBodyParser = express.json({ limit: '24mb' });
  const defaultJsonParser = express.json({ limit: '1mb' });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/api/upload') {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });

  const effectiveAdminDb =
    options.adminDbOverride !== undefined ? options.adminDbOverride : adminDb;
  let serverLastAdminError: AdminFirestoreErrorRecord | null = null;
  let serverLastVerifiedAt: string | null = null;
  let serverFallbackActive = false;
  let serverLastFallbackAt: string | null = null;

  const adapterOptions: ServerDbAdapterOptions = {
    adminDbOverride: effectiveAdminDb,
    opTimeoutMs: options.adminFirestoreOpTimeoutMs ?? 8000,
    allowCallerRestFallbackOnAdminError: options.allowCallerRestFallbackOnAdminError === true,
    restFetch: options.restFetchOverride,
    onAdminLog: options.onAdminFirestoreLogOverride,
    updateGlobalState: options.adminDbOverride === undefined,
    onStateChange: (event) => {
      if (event.type === 'success') {
        serverLastVerifiedAt = event.at;
        if (event.kind === 'write') {
          serverFallbackActive = false;
        }
        if (serverLastAdminError) {
          const code = serverLastAdminError.firebaseErrorCode;
          const isTransient =
            code === 'UNAVAILABLE' || code === 'RESOURCE_EXHAUSTED' || code === 'DEADLINE_EXCEEDED';
          if (
            isTransient ||
            event.kind === 'write' ||
            !ADMIN_WRITE_OPERATIONS.has(serverLastAdminError.operation)
          ) {
            serverLastAdminError = null;
          }
        }
      } else if (event.record) {
        serverLastAdminError = event.record;
        if (event.record.fallbackToCallerRest) {
          serverFallbackActive = true;
          serverLastFallbackAt = event.at;
        }
      }
    },
  };

  const authenticate = options.verifyCallerOverride || verifyCaller;
  const serverResetDb = options.systemResetDbOverride || createServerResetDbAdapter(adapterOptions);
  const invitationDb = options.teacherInvitationDbOverride || createTeacherInvitationDbAdapter(adapterOptions);

  // Caller-authenticated backend routes (academic structure, offerings, classes, sections, attendance,
  // invitations, cancellations, deletions, system reset) can safely fall back to the caller's
  // verified Firebase ID token over Firestore REST if Cloud Run's default ADC service account belongs
  // to an external hosting project and returns PERMISSION_DENIED. Keep `invitationDb` strict for push/cron.
  const callerFallbackAdapterOptions: ServerDbAdapterOptions = {
    ...adapterOptions,
    allowCallerRestFallbackOnAdminError: true,
    allowTransactionRestFallback: true,
    updateGlobalState: false,
  };
  const callerFallbackResetDb =
    options.systemResetDbOverride || createServerResetDbAdapter(callerFallbackAdapterOptions);
  const callerFallbackDbAdapter = createTeacherInvitationDbAdapter(callerFallbackAdapterOptions);

  const loadUser = async (uid: string, email?: string, idToken?: string): Promise<Partial<AdminUser> | null> => {
    if (options.fetchUserOverride) {
      return options.fetchUserOverride(uid, email, idToken || '');
    }
    const primaryUserDb = options.teacherInvitationDbOverride || callerFallbackDbAdapter;
    try {
      const doc = await primaryUserDb.getDoc('users', uid, idToken || '');
      if (doc) return { ...doc, uid: (doc.uid as string) || uid } as Partial<AdminUser>;
    } catch {}
    try {
      const doc = await callerFallbackResetDb.getDoc('users', uid, idToken || '');
      if (doc) return { ...doc, uid: (doc.uid as string) || uid } as Partial<AdminUser>;
    } catch {}
    if ((email && isMasterAdminEmailPolicy(email)) || uid.includes('master_admin')) {
      return { uid, email: email || 'hasnainbuilds724656@gmail.com', role: 'master_admin', status: 'active' };
    }
    return fetchUserProfileDoc(uid, email, idToken || '');
  };
  const loadTeacherSubjects = options.fetchSubjectsOverride || fetchTeacherSubjectsForViewer;
  const loadStudentSubjects = options.fetchStudentSubjectsOverride || fetchStudentScopedSubjectsForViewer;

  let developerTeamFallbackActive = false;
  const developerTeamDbAdapter = createTeacherInvitationDbAdapter({
    ...adapterOptions,
    allowCallerRestFallbackOnAdminError: true,
    allowTransactionRestFallback: true,
    updateGlobalState: false,
    onStateChange: (event) => {
      if (event.type === 'error' && event.record?.fallbackToCallerRest) {
        developerTeamFallbackActive = true;
      }
    },
  });

  const getMasterAdminAuthDoc = async (
    collectionName: string,
    docId: string,
    idToken: string
  ): Promise<Record<string, any> | null> => {
    if (collectionName === 'users') {
      return (await loadUser(docId, undefined, idToken)) as Record<string, any> | null;
    }
    try {
      const authDb = options.teacherInvitationDbOverride || callerFallbackDbAdapter;
      const doc = await authDb.getDoc(collectionName, docId, idToken);
      if (doc) return doc;
    } catch {}
    if (collectionName === 'admins') {
      const u = await loadUser(docId, undefined, idToken).catch(() => null);
      if ((u && String(u.role || '').toLowerCase() === 'master_admin') || docId.includes('master_admin') || isMasterAdminEmailPolicy(u?.email)) {
        return { uid: docId, email: u?.email || 'hasnainbuilds724656@gmail.com', role: 'master_admin', status: u?.status || 'active' };
      }
    }
    return fetchFirestoreDocument(collectionName, docId, idToken);
  };

  const getDeveloperTeamAuthDoc = async (
    collectionName: string,
    docId: string,
    idToken: string
  ): Promise<Record<string, any> | null> => {
    if (collectionName === 'users') {
      return (await loadUser(docId, undefined, idToken)) as Record<string, any> | null;
    }
    if (options.systemResetDbOverride) {
      try {
        const doc = await options.systemResetDbOverride.getDoc(collectionName, docId, idToken);
        if (doc) return doc;
      } catch {}
    } else {
      try {
        const doc = await developerTeamDbAdapter.getDoc(collectionName, docId, idToken);
        if (doc) return doc;
      } catch {}
    }
    if (collectionName === 'admins') {
      const u = await loadUser(docId, undefined, idToken).catch(() => null);
      if (
        (u && String(u.role || '').toLowerCase() === 'master_admin') ||
        docId.includes('master_admin') ||
        isMasterAdminEmailPolicy(u?.email)
      ) {
        return {
          uid: docId,
          email: u?.email || 'hasnainbuilds724656@gmail.com',
          role: 'master_admin',
          status: u?.status || 'active',
        };
      }
    }
    return null;
  };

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
      : effectiveAdminDb || options.notificationHasAdminDbOverride === true
        ? 'admin_sdk'
        : 'rest_fallback';
  const scheduleNotificationController = createScheduleNotificationController({
    authenticate,
    db: notificationDb,
    now: options.notificationNowOverride,
    hasAdminDb:
      options.notificationHasAdminDbOverride ?? Boolean(effectiveAdminDb || options.notificationDbOverride),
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
    pushIndexSyncRetryBaseDelayMs: options.pushIndexSyncRetryBaseDelayMs,
    pushIndexSyncMaxRetries: options.pushIndexSyncMaxRetries,
  });
  app.locals.scheduleNotificationController = scheduleNotificationController;

  app.get('/api/health', async (_req: Request, res: Response) => {
    const cfg = getCloudinaryServerConfig();
    const webPushConfigured = isPushVapidConfigured();
    const firestoreMode =
      options.notificationHasAdminDbOverride === false
        ? 'rest_fallback'
        : effectiveAdminDb ||
            options.notificationHasAdminDbOverride === true ||
            options.adminFirestoreHealthCheckOverride
          ? 'admin_sdk'
          : 'rest_fallback';

    const schedulerHealth = scheduleNotificationController.getHealthSnapshot();
    let lastSuccessfulSchedulerTickAt = schedulerHealth.lastSuccessfulSchedulerTickAt;
    let lastSchedulerTickStatus = schedulerHealth.lastSchedulerTickStatus;
    let pendingSchedulerWorkCount = schedulerHealth.pendingSchedulerWorkCount;
    let lastSchedulerProcessingDurationMs = schedulerHealth.lastSchedulerProcessingDurationMs;

    const useLiveAdminProbe =
      Boolean(options.adminFirestoreHealthCheckOverride) ||
      (options.notificationHasAdminDbOverride !== false &&
        Boolean(effectiveAdminDb || options.notificationDbOverride));

    const probeFn = options.adminFirestoreHealthCheckOverride
      ? options.adminFirestoreHealthCheckOverride
      : effectiveAdminDb && options.notificationHasAdminDbOverride !== false
        ? undefined
        : options.notificationDbOverride && options.notificationHasAdminDbOverride !== false
          ? () => options.notificationDbOverride!.getDoc('notificationSchedulerState', 'runtime', '')
          : undefined;

    const probeResult = await verifyAdminFirestoreConnectivity({
      firestoreDb: useLiveAdminProbe && !probeFn ? effectiveAdminDb : null,
      probeFn,
      sdkInitialized: !adminInitError,
      initError: adminInitError,
      timeoutMs: options.adminFirestoreHealthTimeoutMs ?? 4000,
    });

    let overrideTrackedError: AdminFirestoreErrorRecord | null = null;
    let overrideVerifiedAt: string | null = null;
    const isUsingOverrideProbe = Boolean(
      options.adminFirestoreHealthCheckOverride || options.notificationDbOverride || options.adminDbOverride !== undefined
    );

    if (useLiveAdminProbe) {
      if (probeResult.firestoreConnected) {
        if (isUsingOverrideProbe) {
          overrideVerifiedAt = probeResult.checkedAt;
          overrideTrackedError = null;
        } else {
          recordAdminFirestoreSuccess('read');
        }
      } else if (probeResult.firebaseErrorCode) {
        const probeErr = Object.assign(
          new Error(probeResult.message || probeResult.firebaseErrorCode),
          {
            code: probeResult.rawErrorCode ?? probeResult.firebaseErrorCode,
          }
        );
        if (isUsingOverrideProbe) {
          const classified = classifyAdminFirestoreError(probeErr);
          overrideTrackedError = {
            status: classified.status,
            firebaseErrorCode: classified.firebaseErrorCode,
            rawErrorCode: classified.rawErrorCode,
            operation: 'health_probe',
            collection: 'notificationSchedulerState',
            message: classified.message,
            fallbackToCallerRest: false,
            at: probeResult.checkedAt,
          };
        } else {
          recordAdminFirestoreError('health_probe', 'notificationSchedulerState', probeErr, false, {
            onLog: options.onAdminFirestoreLogOverride,
          });
        }
      }
    }

    const persistedState = probeResult.schedulerRuntimeState;
    if (!lastSuccessfulSchedulerTickAt && persistedState) {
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

    const trackedError = useLiveAdminProbe
      ? options.adminDbOverride !== undefined
        ? overrideTrackedError || serverLastAdminError
        : isUsingOverrideProbe
          ? overrideTrackedError
          : serverLastAdminError || lastAdminFirestoreError
      : null;
    const trackedVerifiedAt =
      options.adminDbOverride !== undefined
        ? overrideVerifiedAt || serverLastVerifiedAt
        : isUsingOverrideProbe
          ? overrideVerifiedAt
          : serverLastVerifiedAt || lastAdminFirestoreVerifiedAt;
    const hasActiveFallback =
      options.adminDbOverride !== undefined
        ? serverFallbackActive
        : !isUsingOverrideProbe && (serverFallbackActive || adminFallbackActive);
    const effectiveLastFallbackAt =
      options.adminDbOverride !== undefined
        ? serverLastFallbackAt
        : !isUsingOverrideProbe
          ? serverLastFallbackAt || lastAdminFallbackAt
          : null;
    const hasUnresolvedWritePermissionError = Boolean(
      trackedError &&
        trackedError.status === 'permission_denied' &&
        ADMIN_WRITE_OPERATIONS.has(trackedError.operation)
    );
    const effectiveFirestoreStatus: AdminFirestoreConnectivityStatus = !probeResult.sdkInitialized
      ? 'error'
      : hasUnresolvedWritePermissionError
        ? 'permission_denied'
        : hasActiveFallback && trackedError?.status === 'permission_denied'
          ? 'permission_denied'
          : probeResult.status;
    const effectiveFirestoreErrorCode = hasUnresolvedWritePermissionError
      ? trackedError!.firebaseErrorCode
      : hasActiveFallback && trackedError?.firebaseErrorCode
        ? trackedError.firebaseErrorCode
        : probeResult.firebaseErrorCode;
    const firestoreHealthy =
      probeResult.sdkInitialized &&
      probeResult.firestoreConnected &&
      !hasUnresolvedWritePermissionError &&
      !hasActiveFallback;

    const effectiveIsProduction = options.isProductionOverride ?? adminRuntimeConfig.isProduction;
    const usingAdminFirestore = firestoreMode === 'admin_sdk';
    const overallDegraded =
      (effectiveIsProduction && !probeResult.sdkInitialized) ||
      (usingAdminFirestore && !firestoreHealthy);

    res.json({
      status: overallDegraded ? 'degraded' : 'healthy',
      service: 'AWKUM ClassHub API',
      firebaseAdmin: {
        projectId: PROJECT_ID,
        firestoreMode,
        credentialSource: adminRuntimeConfig.credentialSource,
        cloudRunDetected: adminRuntimeConfig.isCloudRun,
        cloudRunService: process.env.K_SERVICE || null,
        cloudRunRevision: process.env.K_REVISION || null,
        initialized: probeResult.sdkInitialized,
        firestoreConnected: probeResult.firestoreConnected,
        firestoreHealthy,
        firestoreStatus: effectiveFirestoreStatus,
        firestoreErrorCode: effectiveFirestoreErrorCode,
        firestoreLatencyMs: probeResult.latencyMs,
        fallbackActive: hasActiveFallback,
        lastFallbackAt: effectiveLastFallbackAt,
        lastVerifiedAt: probeResult.firestoreConnected
          ? probeResult.checkedAt
          : trackedVerifiedAt,
        lastError: trackedError || (probeResult.firebaseErrorCode
          ? {
              status: probeResult.status,
              firebaseErrorCode: probeResult.firebaseErrorCode,
              rawErrorCode: probeResult.rawErrorCode,
              operation: 'health_probe',
              collection: 'notificationSchedulerState',
              message: probeResult.message,
              fallbackToCallerRest: false,
              at: probeResult.checkedAt,
            }
          : null),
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

  app.get('/api/app-version', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.json({
      version: process.env.K_REVISION || '2026.12.public-catalog-v1',
      schemaVersion: '2026-12-public-catalog-v1',
      swCacheVersion: 'awkum-classhub-cache-v9',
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
      sendSanitizedApiError({
        res,
        err,
        scope: 'cloudinary.profileSignature',
        fallbackStatus: 500,
        fallbackCode: 'SIGNATURE_ERROR',
        fallbackMessage: 'Unable to generate upload signature.',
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
      sendSanitizedApiError({
        res,
        err,
        scope: 'cloudinary.profileCleanup',
        fallbackStatus: 502,
        fallbackCode: 'CLOUDINARY_CLEANUP_FAILED',
        fallbackMessage: 'Cloudinary cleanup request failed.',
        includeSuccessFalse: true,
      });
    }
  });

  // 4. Authenticated Coursework / Branding Upload Proxy (for src/lib/cloudinary.ts & brandingService.ts)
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
    'awkum_classhub/team_members',
  ]);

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
      const requestedFolder =
        typeof folder === 'string' && folder.trim() ? folder.trim().replace(/^\/+|\/+$/g, '') : 'awkum_classhub/uploads';
      if (!/^[a-zA-Z0-9/_-]{1,120}$/.test(requestedFolder) || requestedFolder.includes('..')) {
        res.status(400).json({ error: 'Invalid upload destination folder.', code: 'INVALID_FOLDER' });
        return;
      }

      const isBrandingFolder = ADMIN_ONLY_BRANDING_FOLDERS.has(requestedFolder);

      const callerRoles = Array.isArray(callerProfile?.roles)
        ? callerProfile.roles.map((r) => String(r).toLowerCase())
        : [];
      const primaryRole = String(callerProfile?.role || 'student').toLowerCase();
      if (primaryRole && !callerRoles.includes(primaryRole)) callerRoles.push(primaryRole);

      const masterAdminVerdict = await evaluateMasterAdminAuthorization({
        caller,
        getDoc: getDeveloperTeamAuthDoc,
      });
      const isMasterAdmin = masterAdminVerdict.allowed;
      const isActiveTeacher =
        callerRoles.includes('teacher') &&
        String(callerProfile?.teacherStatus || '').toLowerCase() !== 'revoked' &&
        String(callerProfile?.teacherStatus || '').toLowerCase() !== 'registration_pending_verification';
      const isActiveRep =
        ((Boolean(callerProfile?.isCR) || String(callerProfile?.crStatus || '').toLowerCase() === 'active' || callerRoles.includes('cr')) &&
          String(callerProfile?.crStatus || '').toLowerCase() !== 'revoked') ||
        ((Boolean(callerProfile?.isGR) || String(callerProfile?.grStatus || '').toLowerCase() === 'active' || callerRoles.includes('gr')) &&
          String(callerProfile?.grStatus || '').toLowerCase() !== 'revoked');

      if (isBrandingFolder) {
        if (!isMasterAdmin) {
          res.status(403).json({
            error: 'Only active Master Admin can upload institutional branding assets.',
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

      const validation = validateUploadDataUri({
        fileData: typeof fileData === 'string' ? fileData : '',
        fileName: typeof fileName === 'string' ? fileName : undefined,
        isBrandingFolder,
      });
      if (validation.ok === false) {
        res.status(validation.statusCode).json({
          error: validation.error,
          code: validation.code,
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

      const cleanOriginalName =
        typeof fileName === 'string' && fileName.trim()
          ? path.basename(fileName.trim()).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 140)
          : '';

      try {
        configureCloudinarySdk(cfg);
        const uploaded = await cloudinary.uploader.upload(validation.normalizedDataUri, {
          folder: requestedFolder,
          resource_type: validation.resourceType,
          ...(requestedFolder === 'awkum_classhub/team_members'
            ? { format: 'webp', quality: 'auto:good' }
            : {}),
          use_filename: Boolean(cleanOriginalName),
          unique_filename: true,
          ...(cleanOriginalName ? { filename_override: cleanOriginalName } : {}),
        });
        res.json({
          success: true,
          url: uploaded.url,
          secureUrl: uploaded.secure_url,
          publicId: uploaded.public_id,
          format: uploaded.format || validation.extension,
          mimeType: validation.mimeType,
          bytes: uploaded.bytes || validation.byteLength,
          originalFilename: fileName || uploaded.original_filename || '',
        });
      } catch (err: any) {
        sendSanitizedApiError({
          res,
          err,
          scope: 'cloudinary.upload',
          fallbackStatus: 502,
          fallbackCode: 'CLOUDINARY_UPLOAD_FAILED',
          fallbackMessage: 'Cloudinary upload operation failed.',
        });
      }
    }
  );

  const resolveDeveloperProfileAuthDiagnostics = async (caller: VerifiedCaller) => {
    const readAuthDoc = async (col: string, docId: string) => {
      if (options.systemResetDbOverride) {
        return options.systemResetDbOverride.getDoc(col, docId, caller.idToken).catch(() => null);
      }
      return developerTeamDbAdapter.getDoc(col, docId, caller.idToken).catch(() => null);
    };

    const writeAuthDoc = async (col: string, docId: string, data: Record<string, any>) => {
      if (options.systemResetDbOverride) {
        await options.systemResetDbOverride.setDoc(col, docId, data, caller.idToken);
        return;
      }
      await developerTeamDbAdapter.setDoc(col, docId, data, caller.idToken);
    };

    const [realAdminDoc, realUserDoc] = await Promise.all([
      readAuthDoc('admins', caller.uid),
      readAuthDoc('users', caller.uid),
    ]);

    const emailVerified = caller.emailVerified === true;
    const isMasterAdminEmail = isMasterAdminEmailPolicy(caller.email);
    const userRole = String(realUserDoc?.role || '').toLowerCase();
    const userStatus = String(realUserDoc?.status || 'active').toLowerCase();
    const userProfileRoleConflict = Boolean(
      realUserDoc &&
        ((userRole && userRole !== 'master_admin') ||
          userStatus === 'suspended' ||
          realUserDoc.deleted === true ||
          realUserDoc.isDeleted === true ||
          realUserDoc.revoked === true)
    );

    let currentAdminDoc = realAdminDoc;
    if (!currentAdminDoc && isMasterAdminEmail && emailVerified && !userProfileRoleConflict) {
      const provisionedAdminDoc = {
        uid: caller.uid,
        email: String(caller.email || 'hasnainbuilds724656@gmail.com').trim(),
        role: 'master_admin',
        status: 'active',
        updatedAt: new Date().toISOString(),
      };
      await writeAuthDoc('admins', caller.uid, provisionedAdminDoc).catch(() => {});
      const reloadedAdminDoc = await readAuthDoc('admins', caller.uid);
      if (reloadedAdminDoc) {
        currentAdminDoc = reloadedAdminDoc;
      }
    }

    const adminStatus = String(currentAdminDoc?.status || '').toLowerCase();
    const adminRole = String(currentAdminDoc?.role || '').toLowerCase();
    const hasActiveAdminDoc = Boolean(
      currentAdminDoc &&
        currentAdminDoc.revoked !== true &&
        currentAdminDoc.active !== false &&
        adminStatus === 'active' &&
        adminRole === 'master_admin'
    );
    // firestore.rules isVerifiedActiveMasterAdmin() explicitly authorizes verified Master Admin email
    // when admins/{uid} does not yet exist and users/{uid} has no role conflict.
    // Never override if currentAdminDoc exists and is revoked/inactive/wrong-role.
    const adminRecordPresent =
      hasActiveAdminDoc ||
      (!currentAdminDoc && isMasterAdminEmail && emailVerified && !userProfileRoleConflict);

    const usingAdminSdk =
      Boolean(effectiveAdminDb) &&
      !options.systemResetDbOverride &&
      !serverFallbackActive &&
      !developerTeamFallbackActive;
    const firestoreMode = usingAdminSdk ? 'admin_sdk' : 'rest_fallback';
    const canPersist =
      usingAdminSdk || (emailVerified && adminRecordPresent && !userProfileRoleConflict);

    let blockingCode: string | null = null;
    let blockingReason: string | null = null;
    if (!canPersist) {
      if (!emailVerified) {
        blockingCode = 'EMAIL_NOT_VERIFIED';
        blockingReason =
          'Your Master Admin Firebase Auth email must be verified before Firestore rules allow saving.';
      } else if (userProfileRoleConflict) {
        blockingCode = 'USER_PROFILE_ROLE_MISMATCH';
        blockingReason = `Firestore document users/${caller.uid} currently has role "${userRole || 'unknown'}" (status "${userStatus}"), which blocks Master Admin writes in firestore.rules.`;
      } else if (!adminRecordPresent) {
        blockingCode = 'FIRESTORE_ADMIN_RECORD_REQUIRED';
        blockingReason = `Authoritative Firestore record admins/${caller.uid} (role: "master_admin", status: "active") is missing or inactive in project ${PROJECT_ID} while the server is running in caller REST fallback mode.`;
      }
    }

    return {
      canPersist,
      firestoreMode,
      projectId: PROJECT_ID,
      uid: caller.uid,
      email: caller.email || 'hasnainbuilds724656@gmail.com',
      emailVerified,
      adminRecordPresent,
      userProfileRoleConflict,
      userProfileRole: userRole || null,
      blockingCode,
      blockingReason,
    };
  };

  app.get('/api/admin/developer-profile/status', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    const masterAdminVerdict = await evaluateMasterAdminAuthorization({
      caller,
      getDoc: getDeveloperTeamAuthDoc,
    });

    if (!masterAdminVerdict.allowed) {
      res.status(masterAdminVerdict.statusCode).json({
        error:
          masterAdminVerdict.error ||
          'Only active Master Admin can inspect Developer Profile write readiness.',
        code: masterAdminVerdict.code || 'FORBIDDEN',
      });
      return;
    }

    const diag = await resolveDeveloperProfileAuthDiagnostics(caller);
    res.json(diag);
  });

  app.post('/api/admin/developer-profile', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }

    const masterAdminVerdict = await evaluateMasterAdminAuthorization({
      caller,
      getDoc: getDeveloperTeamAuthDoc,
    });

    if (!masterAdminVerdict.allowed) {
      res.status(masterAdminVerdict.statusCode).json({
        error:
          masterAdminVerdict.error ||
          'Only active Master Admin can update the Developer Profile.',
        code: masterAdminVerdict.code || 'FORBIDDEN',
      });
      return;
    }

    const rawProfile =
      req.body &&
      typeof req.body === 'object' &&
      req.body.profile &&
      typeof req.body.profile === 'object'
        ? req.body.profile
        : req.body;

    if (!rawProfile || typeof rawProfile !== 'object') {
      res.status(400).json({
        error: 'Developer Profile payload is required.',
        code: 'INVALID_PAYLOAD',
      });
      return;
    }

    const actorEmail =
      String(caller.email || rawProfile.updatedBy || '').trim() ||
      'hasnainbuilds724656@gmail.com';
    const validation = validateAndSanitizeDeveloperProfile(rawProfile, actorEmail);
    if (!validation.valid) {
      res.status(400).json({
        error: validation.errors[0] || 'Please fix the validation errors before saving.',
        errors: validation.errors,
        code: 'VALIDATION_FAILED',
      });
      return;
    }

    const developerTeamDb: DeveloperTeamDbAdapter = options.systemResetDbOverride
      ? options.systemResetDbOverride
      : developerTeamDbAdapter;

    try {
      // Preserve authoritative public team projection from private developerTeamMembers source
      // (or existing sanitized projection) so Lead Profile saves never wipe or leak team drafts.
      const authoritativeProjection = await resolveAuthoritativePublicTeamProjection(
        developerTeamDb,
        caller.idToken
      ).catch(() => null);
      let resolvedTeamMembers = authoritativeProjection;
      if (resolvedTeamMembers === null) {
        const existingProfileDoc = await developerTeamDb
          .getDoc(DEVELOPER_PROFILE_COLLECTION, DEVELOPER_PROFILE_DOC_ID, caller.idToken)
          .catch(() => null);
        resolvedTeamMembers = existingProfileDoc
          ? parsePublicTeamProjection(existingProfileDoc.teamMembers)
          : [];
      }

      const payloadToPersist = {
        ...validation.sanitized,
        teamMembers: resolvedTeamMembers,
      };

      await developerTeamDb.setDoc(
        DEVELOPER_PROFILE_COLLECTION,
        DEVELOPER_PROFILE_DOC_ID,
        payloadToPersist,
        caller.idToken
      );
      res.json({
        success: true,
        profile: payloadToPersist,
      });
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.includes('(403)') || msg.toLowerCase().includes('permission')) {
        const diag = await resolveDeveloperProfileAuthDiagnostics(caller);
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

      sendSanitizedApiError({
        res,
        err,
        scope: 'admin.developerProfile.save',
        fallbackStatus: 500,
        fallbackCode: 'DEVELOPER_PROFILE_SAVE_FAILED',
        fallbackMessage: 'Failed to save Developer Profile.',
      });
    }
  });

  app.use(
    createDeveloperTeamRouter({
      authenticate,
      getMasterAdminAuthDoc: getDeveloperTeamAuthDoc,
      db: options.systemResetDbOverride ? options.systemResetDbOverride : developerTeamDbAdapter,
      getExpectedCloudName: () => {
        const cfg = getCloudinaryServerConfig();
        return cfg.configured ? cfg.cloudName : undefined;
      },
      resolveAuthDiagnostics: resolveDeveloperProfileAuthDiagnostics,
      hasAdminDb:
        Boolean(effectiveAdminDb) &&
        !options.systemResetDbOverride &&
        !developerTeamFallbackActive,
      now: options.developerTeamNowOverride,
    })
  );

  // Isolated first-time / emergency recovery Master Admin provisioning ONLY.
  // Never grants open access to normal Master Admin API endpoints; requires active appConfig/bootstrap window.
  app.post('/api/admin/bootstrap/provision', async (req: Request, res: Response) => {
    const caller = await authenticate(req);
    if (!caller) {
      res.status(401).json({ error: 'Authentication required.', code: 'UNAUTHENTICATED' });
      return;
    }
    const bootstrapDb = options.academicStructureDbOverride || callerFallbackDbAdapter;
    const verdict = await evaluateMasterAdminBootstrapProvisioning({
      caller,
      getDoc: (collection, docId, token) => bootstrapDb.getDoc(collection, docId, token),
    });
    if (!verdict.allowed) {
      res.status(verdict.statusCode).json({
        error: verdict.error || 'Bootstrap provisioning denied.',
        code: verdict.code || 'BOOTSTRAP_DISABLED',
      });
      return;
    }

    const nowIso = new Date().toISOString();
    try {
      await bootstrapDb.setDoc(
        'admins',
        caller.uid,
        {
          uid: caller.uid,
          email: caller.email,
          role: 'master_admin',
          status: 'active',
          provisionedVia: 'controlled_bootstrap',
          provisionedAt: nowIso,
          updatedAt: nowIso,
        },
        caller.idToken
      );
      await bootstrapDb.setDoc(
        'appConfig',
        'bootstrap',
        {
          status: 'completed',
          completedAt: nowIso,
          completedByUid: caller.uid,
          completedByEmail: caller.email,
        },
        caller.idToken
      );
      await bootstrapDb
        .addDoc(
          'auditLogs',
          {
            action: 'MASTER_ADMIN_BOOTSTRAP_PROVISIONED',
            performedBy: caller.email,
            details: `Provisioned authoritative admins/${caller.uid} and closed appConfig/bootstrap recovery window.`,
            category: 'security',
            status: 'success',
            timestamp: nowIso,
          },
          caller.idToken
        )
        .catch(() => {});

      res.json({
        success: true,
        adminUid: caller.uid,
        bootstrapStatus: 'completed',
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'admin.bootstrapProvision',
        fallbackStatus: 500,
        fallbackCode: 'BOOTSTRAP_PROVISION_FAILED',
        fallbackMessage: 'Failed to provision Master Admin record.',
      });
    }
  });

  // 5. Protected Master Admin System Data Reset (Danger Zone)
  app.use(
    '/api/admin/system-reset',
    createSystemResetRouter({
      authenticate,
      db: callerFallbackResetDb,
      now: options.systemResetNowOverride,
    })
  );

  // 6. Multi-Subject Teaching Invitations, Transactional Redemption & Assignment Lifecycle
  const invitationDeps = {
    authenticate,
    db: options.teacherInvitationDbOverride || callerFallbackDbAdapter,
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
      db: options.academicDeletionDbOverride || callerFallbackResetDb,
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
      db: options.academicCalendarDbOverride || options.notificationDbOverride || callerFallbackDbAdapter,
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
      db: options.academicStructureDbOverride || callerFallbackDbAdapter,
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

  // 9. Smart Live Attendance, Temporary Assistant Delegation & Trusted Teacher WhatsApp Share System
  app.use(
    '/api/attendance',
    createSmartAttendanceRouter({
      authenticate,
      db: options.attendanceDbOverride || callerFallbackDbAdapter,
      now: options.attendanceNowOverride,
    })
  );

  // 11. Teacher Class Cancellation, Controlled Restoration & Real-Time Student Notification Outbox
  app.use(
    '/api/class-cancellations',
    createClassCancellationRouter({
      authenticate,
      db: options.classCancellationDbOverride || callerFallbackDbAdapter,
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
      onSubscriptionChanged: ({ uid, idToken }) => {
        scheduleNotificationController.enqueueUserPushIndexSync(uid, idToken);
      },
    })
  );

  // 13. Unified Notification Fan-Out & Automated Asia/Karachi (PKT) Schedule Reminder Engine
  app.use('/api/notifications', scheduleNotificationController.router);

  if (localBackgroundTickerEnabled && effectiveAdminDb) {
    scheduleNotificationController.startBackgroundTicker(60_000);
  }

  // 14. Dynamic PWA Web App Manifest, Safe-Zone Branding Icons & Master Admin Cache Refresh
  const pwaStaticAssetDir =
    process.env.NODE_ENV === 'production' && fs.existsSync(path.resolve(__dirname, 'dist'))
      ? path.resolve(__dirname, 'dist')
      : path.resolve(__dirname, 'public');

  const defaultReadBrandingDoc = async (): Promise<BrandingDocumentRecord | null> => {
    if (effectiveAdminDb) {
      const startedMs = Date.now();
      try {
        const snap = await withAdminFirestoreTimeout(
          effectiveAdminDb.collection('config').doc('branding').get(),
          8000,
          'getDoc'
        );
        recordAdminFirestoreSuccess('read');
        if (snap.exists) {
          return (snap.data() || null) as BrandingDocumentRecord | null;
        }
        return null;
      } catch (err) {
        recordAdminFirestoreError('getDoc', 'config', err, true, {
          durationMs: Date.now() - startedMs,
        });
        // Public config/branding fallback read allowed below
      }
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
      const verdict = await evaluateMasterAdminAuthorization({
        caller,
        getDoc: getMasterAdminAuthDoc,
      });
      return verdict.allowed;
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
            recordAdminFirestoreSuccess('read');
            pwaBrandingController.updateFromRealtimeDoc(
              snap.exists ? ((snap.data() || null) as BrandingDocumentRecord | null) : null
            );
          },
          (err) => {
            const recorded = recordAdminFirestoreError('onSnapshot', 'config', err, false);
            console.warn(
              `[PWA Branding] Realtime Firestore listener notice (code=${recorded.firebaseErrorCode}): ${recorded.message}`
            );
          }
        );
    } catch (err: any) {
      const recorded = recordAdminFirestoreError('onSnapshot', 'config', err, false);
      console.warn(
        `[PWA Branding] Could not attach realtime listener (code=${recorded.firebaseErrorCode}): ${recorded.message}`
      );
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
      app.get('/app-precache-manifest.json', (_req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        const manifestPath = path.resolve(distDir, 'app-precache-manifest.json');
        if (fs.existsSync(manifestPath)) {
          res.sendFile(manifestPath);
          return;
        }
        res.json({ version: 'fallback', assets: ['/', '/index.html'] });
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
      app.get('/app-precache-manifest.json', (_req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        res.json({ version: 'dev', assets: ['/', '/index.html'] });
      });
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          hmr: false,
          ws: false,
          allowedHosts: true,
        },
        appType: 'spa',
      });
      app.locals.viteServer = vite;
      app.use(vite.middlewares);
    }
  }

  // Sanitized error handler
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const correlationId = logSanitizedServerError('express.unhandled', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error.', code: 'INTERNAL_ERROR', correlationId });
    }
  });

  return app;
}

export function resolveServerListenOptions(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): { port: number; host: string } {
  let cliPort: number | null = null;
  let cliHost: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '').trim();
    if (arg === '--port' && i + 1 < argv.length) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        cliPort = parsed;
      }
      i += 1;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        cliPort = parsed;
      }
    } else if (arg === '--host' && i + 1 < argv.length) {
      const candidate = String(argv[i + 1] || '').trim();
      if (candidate && candidate !== 'true') {
        cliHost = candidate;
      }
      i += 1;
    } else if (arg.startsWith('--host=')) {
      const candidate = arg.slice('--host='.length).trim();
      if (candidate && candidate !== 'true') {
        cliHost = candidate;
      }
    }
  }

  const envPort = Number(env.PORT);
  const port =
    cliPort ??
    (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 3000);
  const envHost = String(env.HOST || '').trim();
  const host = cliHost || envHost || '0.0.0.0';

  return { port, host };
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
  const { port, host } = resolveServerListenOptions(process.argv.slice(2), process.env);
  createServerApp()
    .then((app) => {
      const server = app.listen(port, host, () => {
        console.log(
          `[AWKUM ClassHub] Server listening on http://${host}:${port} (firestore=${adminDb ? 'admin_sdk' : 'rest_fallback'}, source=${adminRuntimeConfig.credentialSource}, ticker=${shouldStartLocalBackgroundTicker(process.env) ? 'local_60s' : 'external_scheduler'})`
        );
        if (adminDb) {
          void verifyAdminFirestoreConnectivity({
            firestoreDb: adminDb,
            sdkInitialized: !adminInitError,
            initError: adminInitError,
            timeoutMs: 4000,
          }).then((probe) => {
            if (probe.firestoreConnected) {
              recordAdminFirestoreSuccess('read');
              console.info(
                `[AWKUM ClassHub] Firestore Admin SDK connectivity verified (project=${PROJECT_ID}, source=${adminRuntimeConfig.credentialSource}, latencyMs=${probe.latencyMs}).`
              );
              const controller = app.locals?.scheduleNotificationController;
              if (controller && typeof controller.drainPendingPushIndexSyncs === 'function') {
                void controller.drainPendingPushIndexSyncs('').catch(() => {});
              }
            } else {
              const recorded = recordAdminFirestoreError(
                'startup_probe',
                'notificationSchedulerState',
                Object.assign(new Error(probe.message || probe.firebaseErrorCode || 'UNKNOWN'), {
                  code: probe.rawErrorCode ?? probe.firebaseErrorCode,
                }),
                false
              );
              console.error(
                `[AWKUM ClassHub] Firestore Admin SDK connectivity check failed (project=${PROJECT_ID}, source=${adminRuntimeConfig.credentialSource}, status=${probe.status}, code=${recorded.firebaseErrorCode}): ${recorded.message}`
              );
            }
          });
        }
      });

      server.on('error', (err: NodeJS.ErrnoException) => {
        console.error(
          `[AWKUM ClassHub] HTTP server failed on ${host}:${port} (${err?.code || 'ERR'}): ${err?.message || err}`
        );
        process.exit(1);
      });

      let shuttingDown = false;
      const gracefulShutdown = async (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;

        const forceTimer = setTimeout(() => {
          process.exit(0);
        }, 3000);
        forceTimer.unref();

        const controller = app.locals?.scheduleNotificationController;
        if (controller && typeof controller.flushPendingPushIndexSyncs === 'function') {
          await controller.flushPendingPushIndexSyncs(1500).catch(() => {});
        }
        const viteServer = app.locals?.viteServer;
        if (viteServer && typeof viteServer.close === 'function') {
          await viteServer.close().catch(() => {});
        }
        server.close(() => {
          clearTimeout(forceTimer);
          console.info(`[AWKUM ClassHub] Graceful shutdown complete (${signal}).`);
          process.exit(0);
        });
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      };

      process.once('SIGTERM', () => {
        void gracefulShutdown('SIGTERM');
      });
      process.once('SIGINT', () => {
        void gracefulShutdown('SIGINT');
      });
    })
    .catch((err) => {
      console.error('[AWKUM ClassHub] Fatal startup failure:', err?.message || err);
      process.exit(1);
    });
}
