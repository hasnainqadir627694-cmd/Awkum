import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as webpushModule from 'web-push';
import {
  classifyAdminFirestoreError,
  createServerApp,
  isCloudRunEnvironment,
  isProductionEnvironment,
  resolveFirebaseAdminRuntimeConfig,
  shouldStartLocalBackgroundTicker,
  verifyAdminFirestoreConnectivity,
} from '../../../server';
import {
  getVapidConfigurationState,
  getVapidKeyBundle,
  isPushVapidConfigured,
  resetVapidKeyBundleCache,
} from '../../server/pushNotificationHandler';

const webpush: typeof webpushModule =
  (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

const ROOT = process.cwd();

async function startTestServer(options: Parameters<typeof createServerApp>[0] = {}) {
  const app = await createServerApp({ skipVite: true, skipBackgroundScheduler: true, ...options });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Task 1: Firebase Admin ADC resolves Cloud Run automatically without JSON key file and preserves local REST fallback', () => {
  // 1. Cloud Run environment without GOOGLE_APPLICATION_CREDENTIALS uses cloud_run_adc
  const cloudRunCfg = resolveFirebaseAdminRuntimeConfig({
    K_SERVICE: 'awkum-classhub',
    FIREBASE_PROJECT_ID: 'awku-mardan',
  });
  assert.equal(cloudRunCfg.isCloudRun, true);
  assert.equal(cloudRunCfg.isProduction, true);
  assert.equal(cloudRunCfg.useAdminFirestore, true);
  assert.equal(cloudRunCfg.credentialSource, 'cloud_run_adc');
  assert.equal(cloudRunCfg.projectId, 'awku-mardan');

  // 2. Cloud Run keeps FIREBASE_CONFIG projectId ('awku-mardan') over host GOOGLE_CLOUD_PROJECT unless FIREBASE_PROJECT_ID / VITE_FIREBASE_PROJECT_ID is explicitly set
  const cloudRunGcpProject = resolveFirebaseAdminRuntimeConfig({
    K_REVISION: 'awkum-classhub-00012-abc',
    GOOGLE_CLOUD_PROJECT: 'host-sandbox-gcp-project',
  });
  assert.equal(cloudRunGcpProject.isCloudRun, true);
  assert.equal(cloudRunGcpProject.useAdminFirestore, true);
  assert.equal(cloudRunGcpProject.credentialSource, 'cloud_run_adc');
  assert.equal(cloudRunGcpProject.projectId, 'awku-mardan');

  const cloudRunExplicitViteProject = resolveFirebaseAdminRuntimeConfig({
    K_REVISION: 'awkum-classhub-00012-abc',
    GOOGLE_CLOUD_PROJECT: 'host-sandbox-gcp-project',
    VITE_FIREBASE_PROJECT_ID: 'custom-firebase-project',
  });
  assert.equal(cloudRunExplicitViteProject.projectId, 'custom-firebase-project');

  // 3. Local development without ADC / credentials preserves REST fallback
  const localRestCfg = resolveFirebaseAdminRuntimeConfig({
    NODE_ENV: 'development',
  });
  assert.equal(localRestCfg.isCloudRun, false);
  assert.equal(localRestCfg.isProduction, false);
  assert.equal(localRestCfg.useAdminFirestore, false);
  assert.equal(localRestCfg.credentialSource, 'rest_fallback');
  assert.equal(localRestCfg.projectId, 'awku-mardan');

  // 4. Local development with service account file uses Admin Firestore
  const localSaCfg = resolveFirebaseAdminRuntimeConfig({
    NODE_ENV: 'development',
    GOOGLE_APPLICATION_CREDENTIALS: '/tmp/local-dev-sa.json',
  });
  assert.equal(localSaCfg.useAdminFirestore, true);
  assert.equal(localSaCfg.credentialSource, 'service_account_file');

  // 5. AI Studio dev preview sandbox (NODE_ENV=development + K_SERVICE) preserves REST fallback
  // while still disabling the local 60s background ticker
  const aiStudioPreviewCfg = resolveFirebaseAdminRuntimeConfig({
    NODE_ENV: 'development',
    K_SERVICE: 'aistudio-preview-sandbox',
    K_REVISION: 'aistudio-preview-00001',
  });
  assert.equal(aiStudioPreviewCfg.isCloudRun, true);
  assert.equal(aiStudioPreviewCfg.isProduction, false);
  assert.equal(aiStudioPreviewCfg.useAdminFirestore, false);
  assert.equal(aiStudioPreviewCfg.credentialSource, 'rest_fallback');
  assert.equal(
    shouldStartLocalBackgroundTicker({
      NODE_ENV: 'development',
      K_SERVICE: 'aistudio-preview-sandbox',
      GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json',
    }),
    false
  );

  // 6. Environment helpers accurately detect Cloud Run & production
  assert.equal(isCloudRunEnvironment({ K_SERVICE: 'svc' }), true);
  assert.equal(isCloudRunEnvironment({}), false);
  assert.equal(isProductionEnvironment({ NODE_ENV: 'production' }), true);
  assert.equal(isProductionEnvironment({ K_SERVICE: 'svc' }), true);
  assert.equal(isProductionEnvironment({ NODE_ENV: 'production', K_SERVICE: 'svc' }), true);
  assert.equal(isProductionEnvironment({ NODE_ENV: 'development' }), false);
  assert.equal(isProductionEnvironment({ NODE_ENV: 'development', K_SERVICE: 'preview-svc' }), false);

  // 7. Static singleton guard check in server.ts
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.ts'), 'utf8');
  assert.ok(serverSrc.includes('applicationDefault()'), 'server.ts must use applicationDefault() for ADC');
  assert.ok(serverSrc.includes('getApps().length > 0'), 'server.ts must guard against initializing multiple Admin apps');
});

test('Task 2: In-memory 60s background ticker is disabled on Cloud Run and in production', () => {
  // Never runs on Cloud Run even if GOOGLE_APPLICATION_CREDENTIALS is present
  assert.equal(
    shouldStartLocalBackgroundTicker({
      K_SERVICE: 'awkum-classhub',
      GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json',
    }),
    false
  );
  assert.equal(
    shouldStartLocalBackgroundTicker({
      K_REVISION: 'awkum-classhub-00001',
    }),
    false
  );
  // Never runs when NODE_ENV=production
  assert.equal(
    shouldStartLocalBackgroundTicker({
      NODE_ENV: 'production',
      GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json',
    }),
    false
  );
  // Never runs when explicitly skipped
  assert.equal(
    shouldStartLocalBackgroundTicker(
      { NODE_ENV: 'development', GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json' },
      true
    ),
    false
  );
  // Local dev with service account preserves optional local ticker
  assert.equal(
    shouldStartLocalBackgroundTicker({
      NODE_ENV: 'development',
      GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json',
    }),
    true
  );
  // Local dev without credentials does not run ticker
  assert.equal(shouldStartLocalBackgroundTicker({ NODE_ENV: 'development' }), false);
});

test('Task 3: Production forbids ephemeral VAPID keys, validates persistent env keys, and never exposes private keys', async () => {
  // 1. Missing VAPID keys in production fail clearly without generating random keys
  const missingProd = getVapidConfigurationState({ NODE_ENV: 'production' });
  assert.equal(missingProd.ok, false);
  if (!missingProd.ok) {
    assert.equal(missingProd.code, 'VAPID_NOT_CONFIGURED');
  }

  // 2. Missing VAPID keys on Cloud Run fail clearly without generating random keys
  const missingCloudRun = getVapidConfigurationState({ K_SERVICE: 'awkum-classhub' });
  assert.equal(missingCloudRun.ok, false);
  if (!missingCloudRun.ok) {
    assert.equal(missingCloudRun.code, 'VAPID_NOT_CONFIGURED');
  }

  // 3. Placeholder or partial keys fail clearly in both dev and production
  const placeholderState = getVapidConfigurationState({
    NODE_ENV: 'production',
    VAPID_PUBLIC_KEY: 'YOUR_VAPID_PUBLIC_KEY',
    VAPID_PRIVATE_KEY: 'YOUR_VAPID_PRIVATE_KEY',
    VAPID_SUBJECT: 'mailto:admin@awkum.edu.pk',
  });
  assert.equal(placeholderState.ok, false);
  if (!placeholderState.ok) {
    assert.equal(placeholderState.code, 'VAPID_MISCONFIGURED');
  }

  const partialState = getVapidConfigurationState({
    NODE_ENV: 'development',
    VAPID_PUBLIC_KEY: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
  });
  assert.equal(partialState.ok, false);
  if (!partialState.ok) {
    assert.equal(partialState.code, 'VAPID_MISCONFIGURED');
  }

  // 4. Production requires valid VAPID_SUBJECT alongside persistent keys
  const validPair = webpush.generateVAPIDKeys();
  const missingSubjectProd = getVapidConfigurationState({
    NODE_ENV: 'production',
    VAPID_PUBLIC_KEY: validPair.publicKey,
    VAPID_PRIVATE_KEY: validPair.privateKey,
  });
  assert.equal(missingSubjectProd.ok, false);
  if (!missingSubjectProd.ok) {
    assert.equal(missingSubjectProd.code, 'VAPID_MISCONFIGURED');
  }

  // 5. Valid persistent production keys succeed and never rotate
  const validProd = getVapidConfigurationState({
    NODE_ENV: 'production',
    VAPID_PUBLIC_KEY: validPair.publicKey,
    VAPID_PRIVATE_KEY: validPair.privateKey,
    VAPID_SUBJECT: 'mailto:classhub-notifications@awkum.edu.pk',
  });
  assert.equal(validProd.ok, true);
  if (validProd.ok) {
    assert.equal(validProd.bundle.publicKey, validPair.publicKey);
    assert.equal(validProd.bundle.ephemeral, false);
  }

  // 6. Live Express endpoints verify 503 on missing production VAPID and 200 without privateKey leak when configured
  const prevNodeEnv = process.env.NODE_ENV;
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSub = process.env.VAPID_SUBJECT;

  const memUsers = new Map<string, Record<string, any>>([
    [
      'adm_1',
      {
        uid: 'adm_1',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        roles: ['master_admin'],
        status: 'active',
      },
    ],
  ]);

  const srv = await startTestServer({
    verifyCallerOverride: async (req) => {
      if (req.headers['x-test-admin'] === '1') {
        return {
          uid: 'adm_1',
          email: 'hasnainbuilds724656@gmail.com',
          emailVerified: true,
          idToken: 'tok_admin',
        };
      }
      return null;
    },
    notificationDbOverride: {
      getDoc: async (col, id) => (col === 'users' ? memUsers.get(id) || null : null),
      setDoc: async () => {},
      patchDoc: async () => {},
      listDocs: async () => [],
      queryDocs: async () => [],
      addDoc: async () => 'doc_1',
      deleteDoc: async () => {},
      findInvitationByCode: async () => null,
      runTransaction: async (_t, fn) => fn({} as any),
    },
  });

  try {
    // Missing in production -> 503 on /vapid-public-key and /dispatch; /health stays healthy with webPushConfigured: false
    process.env.NODE_ENV = 'production';
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    delete process.env.VAPID_SUBJECT;
    resetVapidKeyBundleCache();

    assert.equal(isPushVapidConfigured(), false);
    assert.throws(() => getVapidKeyBundle(), /VAPID/i);

    const keyMissingRes = await fetch(`${srv.baseUrl}/api/push/vapid-public-key`);
    assert.equal(keyMissingRes.status, 503);
    const keyMissingJson: any = await keyMissingRes.json();
    assert.equal(keyMissingJson.configured, false);
    assert.equal(keyMissingJson.ephemeral, false);
    assert.equal(keyMissingJson.publicKey, '');
    assert.equal(keyMissingJson.code, 'VAPID_NOT_CONFIGURED');

    const dispatchMissingRes = await fetch(`${srv.baseUrl}/api/push/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin': '1' },
      body: JSON.stringify({
        category: 'assignments',
        title: 'Assignment Posted',
        body: 'Testing missing production VAPID failure.',
      }),
    });
    assert.equal(dispatchMissingRes.status, 503);
    const dispatchMissingJson: any = await dispatchMissingRes.json();
    assert.equal(dispatchMissingJson.code, 'VAPID_NOT_CONFIGURED');

    // Valid persistent production keys -> 200 on /vapid-public-key, zero privateKey leakage
    process.env.VAPID_PUBLIC_KEY = validPair.publicKey;
    process.env.VAPID_PRIVATE_KEY = validPair.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
    resetVapidKeyBundleCache();

    assert.equal(isPushVapidConfigured(), true);
    const keyOkRes = await fetch(`${srv.baseUrl}/api/push/vapid-public-key`);
    assert.equal(keyOkRes.status, 200);
    const keyOkText = await keyOkRes.text();
    assert.equal(keyOkText.includes(validPair.privateKey), false, 'Private VAPID key must never appear in API response');
    const keyOkJson = JSON.parse(keyOkText);
    assert.equal(keyOkJson.publicKey, validPair.publicKey);
    assert.equal(keyOkJson.configured, true);
    assert.equal(keyOkJson.ephemeral, false);

    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.equal(healthText.includes(validPair.privateKey), false, 'Private VAPID key must never appear in /api/health');
    const healthJson = JSON.parse(healthText);
    assert.equal(healthJson.notifications.webPushConfigured, true);
    assert.equal(healthJson.notifications.backgroundTickerEnabled, false);
    assert.ok(healthJson.firebaseAdmin.projectId);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevSub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSub;
    resetVapidKeyBundleCache();
    await srv.close();
  }
});

test('Task 4: firestore.rules restricts pushSubscriptions strictly to owner and Admin with zero cross-user staff reads', () => {
  const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
  const startIdx = rules.indexOf('match /pushSubscriptions/{subId}');
  assert.ok(startIdx !== -1, 'pushSubscriptions match block must exist in firestore.rules');
  const endIdx = rules.indexOf('// 13.', startIdx);
  assert.ok(endIdx > startIdx, 'Expected section boundary after pushSubscriptions block');
  const block = rules.slice(startIdx, endIdx).replace(/\r\n/g, '\n');

  // Zero cross-user reads by teachers, CRs, or GRs
  assert.equal(block.includes('isActiveTeacher()'), false, 'Teachers must not read other users pushSubscriptions');
  assert.equal(block.includes('isActiveRep()'), false, 'CRs/GRs must not read other users pushSubscriptions');
  assert.equal(block.includes('isActiveCR()'), false, 'CRs must not read other users pushSubscriptions');
  assert.equal(block.includes('isActiveGR()'), false, 'GRs must not read other users pushSubscriptions');

  // Strict owner + admin rules on get, list, create, update, delete
  assert.ok(block.includes('allow get: if isAdmin() ||'));
  assert.ok(block.includes('allow list: if isAdmin() ||'));
  assert.ok(block.includes('resource.data.uid == request.auth.uid'));
  assert.ok(block.includes('allow create: if isAdmin() ||'));
  assert.ok(block.includes('allow update: if isAdmin() ||'));
  assert.ok(
    block.includes("resource.data.get('uid', '') == request.auth.uid &&\n        request.resource.data.get('uid', '') == request.auth.uid"),
    'pushSubscriptions update must enforce uid ownership on both existing and incoming document'
  );
  assert.ok(block.includes('allow delete: if isAdmin() ||'));
});

test('Task 5: Single root-scoped service worker public/sw.js is preserved without duplicate SWs or unsupported pushsubscriptionchange', () => {
  const publicFiles = fs.readdirSync(path.join(ROOT, 'public'));
  const swFiles = publicFiles.filter((f) => f.toLowerCase().includes('sw') && f.endsWith('.js'));
  assert.deepEqual(swFiles, ['sw.js'], 'Only a single service worker (public/sw.js) must exist');
  assert.equal(publicFiles.includes('firebase-messaging-sw.js'), false, 'No FCM service worker should be added');

  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main.tsx'), 'utf8');
  assert.match(
    mainSrc,
    /navigator\.serviceWorker\s*\.register\(\s*['"]\/sw\.js['"]\s*,\s*\{\s*scope:\s*['"]\/['"]\s*\}\s*\)/
  );

  const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  assert.ok(swSrc.includes("self.addEventListener('push'"));
  assert.ok(swSrc.includes("self.addEventListener('notificationclick'"));
  assert.ok(swSrc.includes('normalizeNotificationTargetUrl'));
  assert.ok(swSrc.includes('awkum-classhub-offline-db'));
  assert.equal(
    swSrc.includes('pushsubscriptionchange'),
    false,
    'Avoid unsupported pushsubscriptionchange handler in public/sw.js'
  );
});

test('Task 6: Genuine bounded Admin Firestore connectivity check distinguishes verified, PERMISSION_DENIED, UNAVAILABLE, RESOURCE_EXHAUSTED, and DEADLINE_EXCEEDED on /api/health', async () => {
  // 1. Direct unit checks for error classification (with PII redaction)
  const permClass = classifyAdminFirestoreError(
    Object.assign(new Error('7 PERMISSION_DENIED: Missing or insufficient permissions for user@awkum.edu.pk'), { code: 7 })
  );
  assert.equal(permClass.status, 'permission_denied');
  assert.equal(permClass.firebaseErrorCode, 'PERMISSION_DENIED');
  assert.equal(permClass.rawErrorCode, 7);
  assert.equal(permClass.message.includes('user@awkum.edu.pk'), false);

  const unavailClass = classifyAdminFirestoreError(
    Object.assign(new Error('14 UNAVAILABLE: Name resolution failed'), { code: 14 })
  );
  assert.equal(unavailClass.status, 'unavailable');
  assert.equal(unavailClass.firebaseErrorCode, 'UNAVAILABLE');

  const quotaClass = classifyAdminFirestoreError(
    Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded'), { code: 8 })
  );
  assert.equal(quotaClass.status, 'resource_exhausted');
  assert.equal(quotaClass.firebaseErrorCode, 'RESOURCE_EXHAUSTED');

  // 2. Bounded timeout enforcement on hung Firestore probe
  const timeoutProbe = await verifyAdminFirestoreConnectivity({
    sdkInitialized: true,
    timeoutMs: 220,
    probeFn: () => new Promise(() => {}),
  });
  assert.equal(timeoutProbe.sdkInitialized, true);
  assert.equal(timeoutProbe.firestoreConnected, false);
  assert.equal(timeoutProbe.firestoreHealthy, false);
  assert.equal(timeoutProbe.status, 'deadline_exceeded');
  assert.equal(timeoutProbe.firebaseErrorCode, 'DEADLINE_EXCEEDED');

  // 3. HTTP /api/health reflects verified vs failed Admin Firestore probe accurately
  let probeBehavior: 'ok' | 'permission_denied' | 'unavailable' | 'resource_exhausted' = 'ok';
  const srv = await startTestServer({
    isProductionOverride: true,
    notificationHasAdminDbOverride: true,
    adminFirestoreHealthCheckOverride: async () => {
      if (probeBehavior === 'permission_denied') {
        throw Object.assign(new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.'), { code: 7 });
      }
      if (probeBehavior === 'unavailable') {
        throw Object.assign(new Error('14 UNAVAILABLE: Firestore backend unavailable.'), { code: 14 });
      }
      if (probeBehavior === 'resource_exhausted') {
        throw Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 });
      }
      return {
        lastSuccessfulSchedulerTickAt: '2026-11-30T10:00:00.000Z',
        lastSchedulerTickStatus: 'ok',
        pendingSchedulerWorkCount: 0,
        lastSchedulerProcessingDurationMs: 42,
      };
    },
  });

  try {
    // Verified Admin Firestore access -> healthy
    const okRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(okRes.status, 200);
    const okJson: any = await okRes.json();
    assert.equal(okJson.status, 'healthy');
    assert.equal(okJson.firebaseAdmin.initialized, true);
    assert.equal(okJson.firebaseAdmin.firestoreMode, 'admin_sdk');
    assert.equal(okJson.firebaseAdmin.firestoreConnected, true);
    assert.equal(okJson.firebaseAdmin.firestoreHealthy, true);
    assert.equal(okJson.firebaseAdmin.firestoreStatus, 'verified');
    assert.equal(okJson.firebaseAdmin.firestoreErrorCode, null);
    assert.equal(okJson.firebaseAdmin.lastError, null);

    // PERMISSION_DENIED -> degraded (must NOT report Firestore healthy)
    probeBehavior = 'permission_denied';
    const permRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(permRes.status, 200);
    const permJson: any = await permRes.json();
    assert.equal(permJson.status, 'degraded');
    assert.equal(permJson.firebaseAdmin.initialized, true);
    assert.equal(permJson.firebaseAdmin.firestoreConnected, false);
    assert.equal(permJson.firebaseAdmin.firestoreHealthy, false);
    assert.equal(permJson.firebaseAdmin.firestoreStatus, 'permission_denied');
    assert.equal(permJson.firebaseAdmin.firestoreErrorCode, 'PERMISSION_DENIED');
    assert.equal(permJson.firebaseAdmin.lastError?.firebaseErrorCode, 'PERMISSION_DENIED');

    // UNAVAILABLE -> degraded
    probeBehavior = 'unavailable';
    const unavailRes = await fetch(`${srv.baseUrl}/api/health`);
    const unavailJson: any = await unavailRes.json();
    assert.equal(unavailJson.status, 'degraded');
    assert.equal(unavailJson.firebaseAdmin.firestoreStatus, 'unavailable');
    assert.equal(unavailJson.firebaseAdmin.firestoreErrorCode, 'UNAVAILABLE');
    assert.equal(unavailJson.firebaseAdmin.firestoreHealthy, false);

    // RESOURCE_EXHAUSTED -> degraded
    probeBehavior = 'resource_exhausted';
    const quotaRes = await fetch(`${srv.baseUrl}/api/health`);
    const quotaJson: any = await quotaRes.json();
    assert.equal(quotaJson.status, 'degraded');
    assert.equal(quotaJson.firebaseAdmin.firestoreStatus, 'resource_exhausted');
    assert.equal(quotaJson.firebaseAdmin.firestoreErrorCode, 'RESOURCE_EXHAUSTED');
    assert.equal(quotaJson.firebaseAdmin.firestoreHealthy, false);

    // Recovery back to verified -> healthy again
    probeBehavior = 'ok';
    const recoveredRes = await fetch(`${srv.baseUrl}/api/health`);
    const recoveredJson: any = await recoveredRes.json();
    assert.equal(recoveredJson.status, 'healthy');
    assert.equal(recoveredJson.firebaseAdmin.firestoreConnected, true);
    assert.equal(recoveredJson.firebaseAdmin.firestoreHealthy, true);
    assert.equal(recoveredJson.firebaseAdmin.firestoreStatus, 'verified');
  } finally {
    await srv.close();
  }
});
