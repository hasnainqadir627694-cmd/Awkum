import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createServerApp } from '../../../server';
import {
  MASTER_ADMIN_EMAIL_RESET_POLICY,
  PROTECTED_COLLECTIONS,
  REAUTH_MAX_AGE_SECONDS,
  RESET_CONFIRMATION_PHRASE,
  RESET_OPERATION_TTL_SECONDS,
  isProtectedCollection,
  resolveCollectionsForScopes,
} from '../systemResetPolicy';
import { ResetVerifiedCaller, SystemResetDbAdapter } from '../../server/systemResetHandler';

interface SeededStore {
  data: Map<string, Map<string, Record<string, any>>>;
  failNextSetDocCollection?: string;
  corruptBackupReadBack?: boolean;
  failDeleteCollection?: string;
  pauseDeleteResolve?: (() => void) | null;
  deleteStartedPromise?: Promise<void>;
}

function createIsolatedTestDb(initial?: Record<string, Record<string, Record<string, any>>>): {
  store: SeededStore;
  adapter: SystemResetDbAdapter;
} {
  const store: SeededStore = {
    data: new Map(),
  };

  if (initial) {
    for (const [col, docs] of Object.entries(initial)) {
      const colMap = new Map<string, Record<string, any>>();
      for (const [id, payload] of Object.entries(docs)) {
        colMap.set(id, structuredClone(payload));
      }
      store.data.set(col, colMap);
    }
  }

  let autoIdSeq = 1;
  let notifyDeleteStarted: (() => void) | null = null;
  store.deleteStartedPromise = new Promise<void>((resolve) => {
    notifyDeleteStarted = resolve;
  });

  const adapter: SystemResetDbAdapter = {
    getDoc: async (col, docId) => {
      if (col === 'system_pre_reset_backup' && store.corruptBackupReadBack) {
        const real = store.data.get(col)?.get(docId);
        return real ? { ...structuredClone(real), checksumSha256: 'corrupted_hash' } : null;
      }
      const found = store.data.get(col)?.get(docId);
      return found ? structuredClone(found) : null;
    },
    setDoc: async (col, docId, payload) => {
      if (store.failNextSetDocCollection === col) {
        store.failNextSetDocCollection = undefined;
        throw new Error(`Simulated write failure on ${col}`);
      }
      if (!store.data.has(col)) store.data.set(col, new Map());
      store.data.get(col)!.set(docId, structuredClone(payload));
    },
    listDocs: async (col, _idToken, maxDocs = 2500) => {
      const colMap = store.data.get(col);
      if (!colMap) return [];
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, val] of colMap.entries()) {
        if (out.length >= maxDocs) break;
        out.push({ id, data: structuredClone(val) });
      }
      return out;
    },
    deleteDoc: async (col, docId) => {
      if (store.pauseDeleteResolve) {
        notifyDeleteStarted?.();
        await new Promise<void>((resolve) => {
          const prev = store.pauseDeleteResolve!;
          store.pauseDeleteResolve = () => {
            prev();
            resolve();
          };
        });
      }
      if (store.failDeleteCollection === col) {
        throw new Error(`Simulated mid-execution interruption deleting ${col}`);
      }
      store.data.get(col)?.delete(docId);
    },
    addDoc: async (col, payload) => {
      if (!store.data.has(col)) store.data.set(col, new Map());
      const id = `auto_${autoIdSeq++}`;
      store.data.get(col)!.set(id, structuredClone(payload));
      return id;
    },
  };

  return { store, adapter };
}

function seedBaselineUniversityData(): Record<string, Record<string, Record<string, any>>> {
  return {
    admins: {
      uid_master_admin: {
        uid: 'uid_master_admin',
        email: MASTER_ADMIN_EMAIL_RESET_POLICY,
        role: 'master_admin',
        status: 'active',
        active: true,
        revoked: false,
      },
    },
    users: {
      uid_master_admin: {
        uid: 'uid_master_admin',
        email: MASTER_ADMIN_EMAIL_RESET_POLICY,
        role: 'master_admin',
        roles: ['master_admin'],
        emailVerified: true,
        status: 'active',
      },
      uid_student_1: {
        uid: 'uid_student_1',
        email: 'ayesha@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        emailVerified: true,
        status: 'active',
        assignedClass: 'BSSE 1A',
        profileImage: { publicId: 'awkum_classhub/profile_images/uid_student_1/avatar_100' },
      },
      uid_cr_1: {
        uid: 'uid_cr_1',
        email: 'hamza.cr@awkum.edu.pk',
        role: 'cr',
        roles: ['student', 'cr'],
        crStatus: 'active',
        emailVerified: true,
        status: 'active',
        assignedClass: 'BSSE 1A',
      },
      uid_teacher_1: {
        uid: 'uid_teacher_1',
        email: 'tariq@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        emailVerified: true,
        status: 'active',
        assignedSubjects: ['SE-101'],
      },
    },
    subjects: {
      'SE-101': { id: 'SE-101', name: 'Software Engineering', status: 'Assigned' },
    },
    classes: {
      BSSE_1A: { id: 'BSSE_1A', name: 'BSSE 1A' },
    },
    attendanceSessions: {
      BSSE_1A_2026_11_15: { id: 'BSSE_1A_2026_11_15', classId: 'BSSE 1A', finalized: true },
    },
    assignments: {
      asgn_1: { id: 'asgn_1', title: 'Architecture Lab 1', subjectId: 'SE-101' },
    },
    submissions: {
      sub_1: { id: 'sub_1', assignmentId: 'asgn_1', studentId: 'uid_student_1' },
    },
    crAssignments: {
      cr_1: { id: 'cr_1', uid: 'uid_cr_1', status: 'active' },
    },
    teacherAssignments: {
      ta_1: { id: 'ta_1', uid: 'uid_teacher_1', status: 'active' },
    },
    subjectTeacherAssignments: {
      sta_1: { id: 'sta_1', subjectId: 'SE-101', teacherUid: 'uid_teacher_1', status: 'active' },
    },
    roleAuditLogs: {
      rlog_1: { id: 'rlog_1', action: 'CR Granted' },
    },
    _health_checks: {
      probe_1: { status: 'ok' },
      probe_2: { status: 'ok' },
    },
    notifications: {
      notif_1: { title: 'Notice 1' },
    },
    notices: {
      notice_1: { title: 'Campus Alert' },
    },
    scheduleDrafts: {
      draft_BSSE_1A: { entries: [{ id: 'e1' }] },
    },
    aggregates: {
      userStats: { totalAccounts: 999, studentCount: 888 },
    },
  };
}

async function startResetTestServer(initialData = seedBaselineUniversityData()) {
  const { store, adapter } = createIsolatedTestDb(initialData);
  let nowMs = 1_760_000_000_000;
  let activeCaller: ResetVerifiedCaller | null = null;

  const app = await createServerApp({
    skipVite: true,
    verifyCallerOverride: async (req) => {
      if (!activeCaller) return null;
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
      return activeCaller;
    },
    systemResetDbOverride: adapter,
    systemResetNowOverride: () => nowMs,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    store,
    setNowMs: (v: number) => {
      nowMs = v;
    },
    getNowMs: () => nowMs,
    setCaller: (c: ResetVerifiedCaller | null) => {
      activeCaller = c;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Scenario 1-3: Policy strictly separates approved operational scopes from protected collections', () => {
  for (const col of PROTECTED_COLLECTIONS) {
    assert.equal(isProtectedCollection(col), true, `${col} must be protected`);
    const res = resolveCollectionsForScopes([col]);
    assert.equal(res.valid, false, `Selecting ${col} must be blocked`);
  }

  const valid = resolveCollectionsForScopes(['diagnostic_probes', 'operational_notices']);
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.collections, ['_health_checks', 'notifications', 'notices', 'announcements']);
});

test('Scenarios 1-6: Unauthenticated, non-admin, unverified, and stale re-auth callers are strictly blocked', async () => {
  const srv = await startResetTestServer();
  try {
    // 1. Unauthenticated caller -> 401
    srv.setCaller(null);
    const rUnauth = await fetch(`${srv.baseUrl}/api/admin/system-reset/inspect`);
    assert.equal(rUnauth.status, 401);

    // 2. Student -> 403
    srv.setCaller({
      uid: 'uid_student_1',
      email: 'ayesha@awkum.edu.pk',
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/admin/system-reset/inspect`, {
          headers: { Authorization: 'Bearer tok' },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/admin/system-reset/execute`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({ confirmationPhrase: RESET_CONFIRMATION_PHRASE }),
        })
      ).status,
      403
    );

    // 3. Teacher & CR -> 403
    srv.setCaller({
      uid: 'uid_teacher_1',
      email: 'tariq@awkum.edu.pk',
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/admin/system-reset/inspect`, {
          headers: { Authorization: 'Bearer tok' },
        })
      ).status,
      403
    );

    srv.setCaller({
      uid: 'uid_cr_1',
      email: 'hamza.cr@awkum.edu.pk',
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/admin/system-reset/inspect`, {
          headers: { Authorization: 'Bearer tok' },
        })
      ).status,
      403
    );

    // 4. Unverified Master Admin -> 403
    srv.setCaller({
      uid: 'uid_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: false,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/admin/system-reset/inspect`, {
          headers: { Authorization: 'Bearer tok' },
        })
      ).status,
      403
    );

    // 5. Stale auth_time (older than REAUTH_MAX_AGE_SECONDS) rejected on /authorize
    srv.setCaller({
      uid: 'uid_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000) - (REAUTH_MAX_AGE_SECONDS + 30),
      idToken: 'tok',
    });
    const staleRes = await fetch(`${srv.baseUrl}/api/admin/system-reset/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ selectedScopes: ['diagnostic_probes'] }),
    });
    assert.equal(staleRes.status, 401);
    const staleJson: any = await staleRes.json();
    assert.equal(staleJson.code, 'REAUTH_EXPIRED');

    // 6. Protected collection scope rejected -> 400
    srv.setCaller({
      uid: 'uid_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });
    const badScope = await fetch(`${srv.baseUrl}/api/admin/system-reset/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ selectedScopes: ['users', 'attendanceSessions'] }),
    });
    assert.equal(badScope.status, 400);
  } finally {
    await srv.close();
  }
});

test('Scenarios 7-11: Cancel, wrong phrase, missing/corrupt backup, expiry, and mid-flow revocation block execution', async () => {
  const srv = await startResetTestServer();
  try {
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer tok' };
    srv.setCaller({
      uid: 'uid_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      signInProvider: 'password',
      idToken: 'tok',
    });

    // Authorize op 1 and immediately cancel
    const authRes1: any = await (
      await fetch(`${srv.baseUrl}/api/admin/system-reset/authorize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ selectedScopes: ['diagnostic_probes'] }),
      })
    ).json();
    const cancelRes = await fetch(`${srv.baseUrl}/api/admin/system-reset/cancel`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operationId: authRes1.operationId }),
    });
    assert.equal(cancelRes.status, 200);

    // Executing cancelled op fails with 409
    const execCancelled = await fetch(`${srv.baseUrl}/api/admin/system-reset/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authRes1.operationId,
        challengeNonce: authRes1.challengeNonce,
        backupId: 'bkp_fake',
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    });
    assert.equal(execCancelled.status, 409);

    // Authorize op 2 for wrong phrase & missing backup checks
    const authRes2: any = await (
      await fetch(`${srv.baseUrl}/api/admin/system-reset/authorize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ selectedScopes: ['diagnostic_probes'] }),
      })
    ).json();

    // Execute without backup -> 412 BACKUP_REQUIRED
    const noBackupExec = await fetch(`${srv.baseUrl}/api/admin/system-reset/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authRes2.operationId,
        challengeNonce: authRes2.challengeNonce,
        backupId: 'missing',
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    });
    assert.equal(noBackupExec.status, 412);

    // Backup verification read-back corruption -> 500 BACKUP_VERIFICATION_FAILED
    srv.store.corruptBackupReadBack = true;
    const corruptBackupRes = await fetch(`${srv.baseUrl}/api/admin/system-reset/backup`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authRes2.operationId,
        challengeNonce: authRes2.challengeNonce,
      }),
    });
    assert.equal(corruptBackupRes.status, 500);
    srv.store.corruptBackupReadBack = false;

    // Create valid backup
    const goodBackup: any = await (
      await fetch(`${srv.baseUrl}/api/admin/system-reset/backup`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          operationId: authRes2.operationId,
          challengeNonce: authRes2.challengeNonce,
        }),
      })
    ).json();
    assert.ok(goodBackup.backupId);

    // Wrong confirmation phrase -> 400
    const wrongPhrase = await fetch(`${srv.baseUrl}/api/admin/system-reset/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authRes2.operationId,
        challengeNonce: authRes2.challengeNonce,
        backupId: goodBackup.backupId,
        confirmationPhrase: 'reset awkum classhub',
      }),
    });
    assert.equal(wrongPhrase.status, 400);
    assert.equal(srv.store.data.get('_health_checks')?.size, 2);

    // Mid-flow admin revocation -> 403
    srv.store.data.get('admins')!.set('uid_master_admin', {
      uid: 'uid_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      revoked: true,
    });
    const revokedRes = await fetch(`${srv.baseUrl}/api/admin/system-reset/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authRes2.operationId,
        challengeNonce: authRes2.challengeNonce,
        backupId: goodBackup.backupId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    });
    assert.equal(revokedRes.status, 403);
    srv.store.data.get('admins')!.set('uid_master_admin', {
      uid: 'uid_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      revoked: false,
      role: 'master_admin',
      status: 'active',
      active: true,
    });

    // Expiry -> 410 OPERATION_EXPIRED
    const expiredNow = srv.getNowMs() + (RESET_OPERATION_TTL_SECONDS + 10) * 1000;
    srv.setNowMs(expiredNow);
    srv.setCaller({
      uid: 'uid_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(expiredNow / 1000),
      idToken: 'tok',
    });
    const expiredExec = await fetch(`${srv.baseUrl}/api/admin/system-reset/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authRes2.operationId,
        challengeNonce: authRes2.challengeNonce,
        backupId: goodBackup.backupId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    });
    assert.equal(expiredExec.status, 410);
  } finally {
    await srv.close();
  }
});

test('Scenarios 12-14: Concurrent double-submit prevention, partial-failure reporting, full scoped reset & protected preservation', async () => {
  // Part A: Interrupted mid-execution reports partial_failure and blocks blind retry
  const srvPartial = await startResetTestServer();
  try {
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer tok' };
    srvPartial.setCaller({
      uid: 'uid_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srvPartial.getNowMs() / 1000),
      idToken: 'tok',
    });

    const authPartial: any = await (
      await fetch(`${srvPartial.baseUrl}/api/admin/system-reset/authorize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ selectedScopes: ['diagnostic_probes', 'operational_notices'] }),
      })
    ).json();
    const bkpPartial: any = await (
      await fetch(`${srvPartial.baseUrl}/api/admin/system-reset/backup`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          operationId: authPartial.operationId,
          challengeNonce: authPartial.challengeNonce,
        }),
      })
    ).json();

    srvPartial.store.failDeleteCollection = 'notices';
    const failExec = await fetch(`${srvPartial.baseUrl}/api/admin/system-reset/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authPartial.operationId,
        challengeNonce: authPartial.challengeNonce,
        backupId: bkpPartial.backupId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    });
    assert.equal(failExec.status, 500);
    const failJson: any = await failExec.json();
    assert.equal(failJson.status, 'partial_failure');
    assert.equal(failJson.backupId, bkpPartial.backupId);
    assert.deepEqual(failJson.collectionsFailed, ['notices']);

    // Status lookup redacts challengeNonce & confirms partial_failure
    const statusJson: any = await (
      await fetch(`${srvPartial.baseUrl}/api/admin/system-reset/status/${authPartial.operationId}`, {
        headers: { Authorization: 'Bearer tok' },
      })
    ).json();
    assert.equal(statusJson.status, 'partial_failure');
    assert.equal('challengeNonce' in statusJson, false);

    // Blind resubmit blocked -> 409 OPERATION_INTERRUPTED
    const retryExec = await fetch(`${srvPartial.baseUrl}/api/admin/system-reset/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authPartial.operationId,
        challengeNonce: authPartial.challengeNonce,
        backupId: bkpPartial.backupId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    });
    assert.equal(retryExec.status, 409);
  } finally {
    await srvPartial.close();
  }

  // Part B: Full success + concurrency lock + idempotency + aggregate rebuild + protected retention
  const srv = await startResetTestServer();
  try {
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer tok' };
    srv.setCaller({
      uid: 'uid_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });

    const authOk: any = await (
      await fetch(`${srv.baseUrl}/api/admin/system-reset/authorize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          selectedScopes: [
            'diagnostic_probes',
            'operational_notices',
            'timetable_drafts',
            'cached_aggregates',
          ],
        }),
      })
    ).json();
    const bkpOk: any = await (
      await fetch(`${srv.baseUrl}/api/admin/system-reset/backup`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          operationId: authOk.operationId,
          challengeNonce: authOk.challengeNonce,
        }),
      })
    ).json();

    // Pause first delete to test simultaneous duplicate submission lock
    let releasePause!: () => void;
    srv.store.pauseDeleteResolve = () => {};
    const firstPromise = fetch(`${srv.baseUrl}/api/admin/system-reset/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authOk.operationId,
        challengeNonce: authOk.challengeNonce,
        backupId: bkpOk.backupId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    });

    await srv.store.deleteStartedPromise;
    // Duplicate submission while executing -> 409 OPERATION_IN_PROGRESS
    const dupRes = await fetch(`${srv.baseUrl}/api/admin/system-reset/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authOk.operationId,
        challengeNonce: authOk.challengeNonce,
        backupId: bkpOk.backupId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    });
    assert.equal(dupRes.status, 409);

    releasePause = srv.store.pauseDeleteResolve!;
    srv.store.pauseDeleteResolve = null;
    releasePause();

    const firstRes = await firstPromise;
    assert.equal(firstRes.status, 200);
    const successJson: any = await firstRes.json();
    assert.equal(successJson.success, true);
    assert.equal(successJson.deletedCount, 6); // 2 probes + 1 notif + 1 notice + 1 draft + 1 cached aggregate

    // Replaying completed op -> 409 ALREADY_EXECUTED
    const replayRes = await fetch(`${srv.baseUrl}/api/admin/system-reset/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationId: authOk.operationId,
        challengeNonce: authOk.challengeNonce,
        backupId: bkpOk.backupId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    });
    assert.equal(replayRes.status, 409);

    // Operational collections cleared & aggregate accurately rebuilt from 4 users
    assert.equal(srv.store.data.get('_health_checks')?.size, 0);
    assert.equal(srv.store.data.get('notifications')?.size, 0);
    assert.equal(srv.store.data.get('notices')?.size, 0);
    assert.equal(srv.store.data.get('scheduleDrafts')?.size, 0);

    const rebuiltStats = srv.store.data.get('aggregates')?.get('userStats');
    assert.equal(rebuiltStats?.totalAccounts, 4);
    assert.equal(rebuiltStats?.studentCount, 2);
    assert.equal(rebuiltStats?.crCount, 1);
    assert.equal(rebuiltStats?.teacherCount, 1);

    // Every protected collection 100% intact
    assert.equal(srv.store.data.get('users')?.size, 4);
    assert.equal(srv.store.data.get('admins')?.size, 1);
    assert.equal(srv.store.data.get('subjects')?.size, 1);
    assert.equal(srv.store.data.get('classes')?.size, 1);
    assert.equal(srv.store.data.get('attendanceSessions')?.size, 1);
    assert.equal(srv.store.data.get('assignments')?.size, 1);
    assert.equal(srv.store.data.get('submissions')?.size, 1);
    assert.equal(srv.store.data.get('crAssignments')?.size, 1);
    assert.equal(srv.store.data.get('teacherAssignments')?.size, 1);
    assert.equal(srv.store.data.get('subjectTeacherAssignments')?.size, 1);
    assert.equal(srv.store.data.get('roleAuditLogs')?.size, 1);
    assert.equal(srv.store.data.get('system_pre_reset_backup')?.size, 1);
    assert.ok((srv.store.data.get('auditLogs')?.size || 0) >= 2);
  } finally {
    await srv.close();
  }
});

test('Scenario 15: UI isolation, bottom sidebar placement, zero client deletion, and Firestore rules hardening', () => {
  const root = process.cwd();
  const dashboardSrc = fs.readFileSync(
    path.join(root, 'src/components/admin/AdminDashboardOverview.tsx'),
    'utf8'
  );
  const settingsSrc = fs.readFileSync(
    path.join(root, 'src/components/admin/SettingsSecurityView.tsx'),
    'utf8'
  );
  const layoutSrc = fs.readFileSync(
    path.join(root, 'src/components/admin/AdminLayout.tsx'),
    'utf8'
  ).replace(/\r\n/g, '\n');
  const dangerViewSrc = fs.readFileSync(
    path.join(root, 'src/components/admin/DangerZoneResetView.tsx'),
    'utf8'
  ).replace(/\r\n/g, '\n');
  const clientServiceSrc = fs.readFileSync(
    path.join(root, 'src/lib/systemResetService.ts'),
    'utf8'
  );
  const rulesSrc = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');

  // 1. Reset UI completely removed from Dashboard Overview and Settings
  assert.equal(dashboardSrc.includes('systemResetService'), false);
  assert.equal(dashboardSrc.includes('Wipe & Reset'), false);
  assert.equal(dashboardSrc.includes('Reset & Wipe'), false);
  assert.equal(settingsSrc.includes('systemResetService'), false);
  assert.equal(settingsSrc.includes('Complete System Wipe'), false);

  // 2. Danger Zone placed at bottom of Desktop & Mobile sidebars outside scrollable <nav>
  const navCloseIdx = layoutSrc.indexOf('</nav>');
  const dangerBtnIdx = layoutSrc.indexOf('Danger Zone — Data Reset');
  const logoutSectionIdx = layoutSrc.indexOf('Bottom User Profile & Logout');
  assert.ok(navCloseIdx > 0 && dangerBtnIdx > navCloseIdx && dangerBtnIdx < logoutSectionIdx);
  assert.equal((layoutSrc.match(/Danger Zone — Data Reset/g) || []).length, 2);

  // 3. DangerZoneResetView enforces exact required texts, default cancel focus, zero password persistence
  const normalizedDangerView = dangerViewSrc.replace(/\s+/g, ' ');
  assert.ok(normalizedDangerView.includes('DANGER ZONE'));
  assert.ok(normalizedDangerView.includes('System Data Reset'));
  assert.ok(
    normalizedDangerView.includes(
      'This operation can permanently remove application data and academic records. Proceed only if you fully understand the consequences.'
    )
  );
  assert.ok(
    normalizedDangerView.includes(
      'Are you absolutely sure you want to proceed with this data reset?'
    )
  );
  assert.ok(normalizedDangerView.includes('PERMANENTLY RESET SELECTED DATA'));
  assert.ok(dangerViewSrc.includes('cancelWarningBtnRef.current?.focus()'));
  assert.equal(/localStorage|sessionStorage/.test(dangerViewSrc), false);
  assert.equal(/localStorage|sessionStorage|deleteDoc/.test(clientServiceSrc), false);

  // 4. Firestore rules lock backup & operation logs against client tampering/deletion
  assert.match(rulesSrc, /match \/system_pre_reset_backup\/\{docId\}[\s\S]*?allow update, delete:\s*if false;/);
  assert.match(rulesSrc, /match \/systemResetOperations\/\{operationId\}[\s\S]*?allow delete:\s*if false;/);
});

test('Scenario 16: Immediate Entry Gate & persistence security prevents auto-wiping, auto-inspection, and auto-entry into Danger Zone', () => {
  const root = process.cwd();
  const dangerViewSrc = fs.readFileSync(
    path.join(root, 'src/components/admin/DangerZoneResetView.tsx'),
    'utf8'
  ).replace(/\r\n/g, '\n');
  const layoutSrc = fs.readFileSync(
    path.join(root, 'src/components/admin/AdminLayout.tsx'),
    'utf8'
  ).replace(/\r\n/g, '\n');

  // 1. DangerZoneResetView requires Master Admin password immediately upon entry before showing controls
  assert.ok(dangerViewSrc.includes('const [isEntryUnlocked, setIsEntryUnlocked] = useState<boolean>(false)'));
  assert.ok(dangerViewSrc.includes('Gate 0: Immediate Master Admin Authentication Required'));
  assert.ok(dangerViewSrc.includes('handleEntryPasswordSubmit'));
  assert.ok(dangerViewSrc.includes('reauthenticateMasterAdminWithPassword'));
  assert.ok(dangerViewSrc.includes('Verify &amp; Enter Danger Zone'));

  // 2. Zero automatic inspection or data fetches on mount without unlocking
  assert.equal(dangerViewSrc.includes('useEffect(() => {\n    loadInspection();\n  }, []);'), false);

  // 3. AdminLayout never restores danger-zone from localStorage on reload
  assert.ok(layoutSrc.includes("if (cachedView === 'danger-zone') {\n        return 'dashboard';\n      }"));
  assert.ok(layoutSrc.includes("adminView: activeView === 'danger-zone' ? 'dashboard' : activeView"));
});

