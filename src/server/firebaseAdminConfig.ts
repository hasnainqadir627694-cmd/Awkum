import { FIREBASE_CONFIG } from '../lib/firebaseConfig';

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
