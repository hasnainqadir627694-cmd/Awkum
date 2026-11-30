import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FirebaseVerificationUserLike,
  MASTER_ADMIN_VERIFICATION_COOLDOWN_SECONDS,
  MASTER_ADMIN_VERIFICATION_MESSAGES,
  formatVerificationCooldownMessage,
  isAuthorizedMasterAdminForEmailVerification,
  refreshMasterAdminEmailVerificationStatus,
  resolveMasterAdminVerificationViewState,
  sendMasterAdminVerificationEmail,
} from '../masterAdminEmailVerification';
import { MASTER_ADMIN_EMAIL_RESET_POLICY } from '../systemResetPolicy';

function createFakeFirebaseUser(
  overrides: Partial<FirebaseVerificationUserLike> = {}
): FirebaseVerificationUserLike & { tokenRefreshCalls: boolean[] } {
  const tokenRefreshCalls: boolean[] = [];
  return {
    uid: 'firebase-master-admin-uid',
    email: MASTER_ADMIN_EMAIL_RESET_POLICY,
    emailVerified: false,
    tokenRefreshCalls,
    getIdToken: async (forceRefresh?: boolean) => {
      tokenRefreshCalls.push(Boolean(forceRefresh));
      return 'refreshed-mock-id-token';
    },
    ...overrides,
  };
}

const MASTER_ADMIN_PROFILE = {
  uid: 'firebase-master-admin-uid',
  email: MASTER_ADMIN_EMAIL_RESET_POLICY,
  role: 'master_admin' as const,
  roles: ['master_admin' as const],
  status: 'active' as const,
};

test('Case 1: Unverified Master Admin sees the unverified Email Verification card state', () => {
  const fbUser = createFakeFirebaseUser({ emailVerified: false });
  assert.equal(
    isAuthorizedMasterAdminForEmailVerification(MASTER_ADMIN_PROFILE, fbUser),
    true
  );
  assert.equal(
    resolveMasterAdminVerificationViewState(MASTER_ADMIN_PROFILE, fbUser),
    'unverified'
  );
  assert.equal(
    MASTER_ADMIN_VERIFICATION_MESSAGES.initialUnverified,
    'Your email is not verified.'
  );
  assert.equal(
    MASTER_ADMIN_VERIFICATION_MESSAGES.unverifiedDescription,
    'Your administrator email address is not verified. Verify your email to secure your administrator account and complete the required authentication checks.'
  );
});

test('Case 2: Verified Master Admin sees the verified state', () => {
  const fbUser = createFakeFirebaseUser({ emailVerified: true });
  assert.equal(
    resolveMasterAdminVerificationViewState(MASTER_ADMIN_PROFILE, fbUser),
    'verified'
  );
  assert.equal(
    MASTER_ADMIN_VERIFICATION_MESSAGES.verifiedStatus,
    'Your administrator email is verified.'
  );
});

test('Case 3: Student, Teacher, CR, GR, suspended, unauthenticated, and mismatched accounts do not see the Master Admin-only card', () => {
  const nonAdminCases = [
    {
      label: 'student',
      profile: {
        uid: 'uid-stu',
        email: 'student@awkum.edu.pk',
        role: 'student' as const,
        roles: ['student' as const],
        status: 'active' as const,
      },
      fb: createFakeFirebaseUser({ uid: 'uid-stu', email: 'student@awkum.edu.pk' }),
    },
    {
      label: 'teacher',
      profile: {
        uid: 'uid-tea',
        email: 'teacher@awkum.edu.pk',
        role: 'teacher' as const,
        roles: ['teacher' as const],
        status: 'active' as const,
      },
      fb: createFakeFirebaseUser({ uid: 'uid-tea', email: 'teacher@awkum.edu.pk' }),
    },
    {
      label: 'cr',
      profile: {
        uid: 'uid-cr',
        email: 'cr@awkum.edu.pk',
        role: 'cr' as const,
        roles: ['student' as const, 'cr' as const],
        status: 'active' as const,
      },
      fb: createFakeFirebaseUser({ uid: 'uid-cr', email: 'cr@awkum.edu.pk' }),
    },
    {
      label: 'gr',
      profile: {
        uid: 'uid-gr',
        email: 'gr@awkum.edu.pk',
        role: 'gr' as const,
        roles: ['student' as const, 'gr' as const],
        status: 'active' as const,
      },
      fb: createFakeFirebaseUser({ uid: 'uid-gr', email: 'gr@awkum.edu.pk' }),
    },
    {
      label: 'suspended master_admin',
      profile: {
        ...MASTER_ADMIN_PROFILE,
        status: 'suspended' as const,
      },
      fb: createFakeFirebaseUser(),
    },
    {
      label: 'mismatched Firebase email',
      profile: MASTER_ADMIN_PROFILE,
      fb: createFakeFirebaseUser({ email: 'other.person@gmail.com' }),
    },
    {
      label: 'mismatched Firebase UID',
      profile: MASTER_ADMIN_PROFILE,
      fb: createFakeFirebaseUser({ uid: 'different-uid' }),
    },
    {
      label: 'unauthenticated (null firebaseUser)',
      profile: MASTER_ADMIN_PROFILE,
      fb: null,
    },
  ];

  for (const item of nonAdminCases) {
    assert.equal(
      resolveMasterAdminVerificationViewState(item.profile, item.fb),
      'hidden',
      `Expected hidden for ${item.label}`
    );
  }
});

test('Case 4: Verification email is sent strictly to the currently authenticated Master Admin Firebase user', async () => {
  const fbUser = createFakeFirebaseUser({ emailVerified: false });
  const sentToUsers: FirebaseVerificationUserLike[] = [];

  const result = await sendMasterAdminVerificationEmail({
    currentUser: MASTER_ADMIN_PROFILE,
    firebaseUser: fbUser,
    sendEmailVerificationFn: async (user) => {
      sentToUsers.push(user);
    },
    lastSentAtMs: null,
    nowMs: 1_700_000_000_000,
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 'sent');
  assert.equal(
    result.message,
    'Verification email sent successfully. Please check your inbox and spam folder.'
  );
  assert.equal(result.cooldownRemainingSeconds, MASTER_ADMIN_VERIFICATION_COOLDOWN_SECONDS);
  assert.equal(sentToUsers.length, 1);
  assert.equal(sentToUsers[0], fbUser);
  assert.equal(sentToUsers[0].email, MASTER_ADMIN_EMAIL_RESET_POLICY);

  // Non-master-admin caller cannot trigger sendEmailVerification
  const studentFb = createFakeFirebaseUser({
    uid: 'uid-stu',
    email: 'student@awkum.edu.pk',
  });
  const unauthorizedRes = await sendMasterAdminVerificationEmail({
    currentUser: {
      uid: 'uid-stu',
      email: 'student@awkum.edu.pk',
      role: 'student',
      roles: ['student'],
      status: 'active',
    },
    firebaseUser: studentFb,
    sendEmailVerificationFn: async (user) => {
      sentToUsers.push(user);
    },
    lastSentAtMs: null,
  });
  assert.equal(unauthorizedRes.ok, false);
  assert.equal(unauthorizedRes.status, 'unauthorized');
  assert.equal(sentToUsers.length, 1);
});

test('Case 5: Repeated send requests are protected by a 60-second cooldown with accurate countdown text', async () => {
  const fbUser = createFakeFirebaseUser({ emailVerified: false });
  let sendCalls = 0;
  const t0 = 1_700_000_000_000;

  const first = await sendMasterAdminVerificationEmail({
    currentUser: MASTER_ADMIN_PROFILE,
    firebaseUser: fbUser,
    sendEmailVerificationFn: async () => {
      sendCalls += 1;
    },
    lastSentAtMs: null,
    nowMs: t0,
  });
  assert.equal(first.ok, true);
  assert.equal(first.sentAtMs, t0);
  assert.equal(sendCalls, 1);

  // 15 seconds later -> 45 seconds remaining
  const blocked = await sendMasterAdminVerificationEmail({
    currentUser: MASTER_ADMIN_PROFILE,
    firebaseUser: fbUser,
    sendEmailVerificationFn: async () => {
      sendCalls += 1;
    },
    lastSentAtMs: first.sentAtMs!,
    nowMs: t0 + 15_000,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'cooldown_active');
  assert.equal(blocked.cooldownRemainingSeconds, 45);
  assert.equal(blocked.message, 'Resend available in 45 seconds');
  assert.equal(formatVerificationCooldownMessage(1), 'Resend available in 1 second');
  assert.equal(sendCalls, 1);

  // After full 60 seconds -> allowed again
  const allowedAgain = await sendMasterAdminVerificationEmail({
    currentUser: MASTER_ADMIN_PROFILE,
    firebaseUser: fbUser,
    sendEmailVerificationFn: async () => {
      sendCalls += 1;
    },
    lastSentAtMs: first.sentAtMs!,
    nowMs: t0 + 60_000,
  });
  assert.equal(allowedAgain.ok, true);
  assert.equal(allowedAgain.status, 'sent');
  assert.equal(sendCalls, 2);
});

test('Case 6: Firebase verification errors are handled cleanly and safely', async () => {
  const fbUser = createFakeFirebaseUser({ emailVerified: false });

  const tooMany = await sendMasterAdminVerificationEmail({
    currentUser: MASTER_ADMIN_PROFILE,
    firebaseUser: fbUser,
    sendEmailVerificationFn: async () => {
      const err: any = new Error('Firebase: Error (auth/too-many-requests).');
      err.code = 'auth/too-many-requests';
      throw err;
    },
    lastSentAtMs: null,
    nowMs: 1_700_000_000_000,
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.status, 'error');
  assert.equal(tooMany.errorCode, 'auth/too-many-requests');
  assert.equal(tooMany.cooldownRemainingSeconds, 60);
  assert.ok(tooMany.message.toLowerCase().includes('too many'));

  const netErr = await sendMasterAdminVerificationEmail({
    currentUser: MASTER_ADMIN_PROFILE,
    firebaseUser: fbUser,
    sendEmailVerificationFn: async () => {
      const err: any = new Error('Network error');
      err.code = 'auth/network-request-failed';
      throw err;
    },
    lastSentAtMs: null,
  });
  assert.equal(netErr.ok, false);
  assert.equal(netErr.errorCode, 'auth/network-request-failed');
  assert.equal(netErr.cooldownRemainingSeconds, 0);
  assert.ok(netErr.message.toLowerCase().includes('network'));
});

test('Case 7 & Case 8: Reloading Firebase user updates emailVerified status and force-refreshes ID token ONLY after verification succeeds', async () => {
  const fbUser = createFakeFirebaseUser({ emailVerified: false });
  let reloadCalls = 0;

  // Before clicking link in Gmail: reload keeps emailVerified = false, ID token NOT force-refreshed
  const beforeClick = await refreshMasterAdminEmailVerificationStatus({
    currentUser: MASTER_ADMIN_PROFILE,
    firebaseUser: fbUser,
    reloadFn: async () => {
      reloadCalls += 1;
    },
  });
  assert.equal(reloadCalls, 1);
  assert.equal(beforeClick.ok, true);
  assert.equal(beforeClick.emailVerified, false);
  assert.equal(beforeClick.tokenRefreshed, false);
  assert.equal(fbUser.tokenRefreshCalls.length, 0);

  // After clicking link in Gmail: Firebase reload flips emailVerified to true -> getIdToken(true) runs
  const afterClick = await refreshMasterAdminEmailVerificationStatus({
    currentUser: MASTER_ADMIN_PROFILE,
    firebaseUser: fbUser,
    reloadFn: async (user) => {
      reloadCalls += 1;
      user.emailVerified = true;
    },
  });
  assert.equal(reloadCalls, 2);
  assert.equal(afterClick.ok, true);
  assert.equal(afterClick.emailVerified, true);
  assert.equal(afterClick.tokenRefreshed, true);
  assert.equal(
    afterClick.message,
    'Your administrator email has been successfully verified!'
  );
  assert.deepEqual(fbUser.tokenRefreshCalls, [true]);
});

test('Case 9 & Case 10: Security invariants — Settings & Security isolation, no Admin SDK bypass, no manual emailVerified mutation, other portals untouched', () => {
  const root = process.cwd();
  const cardSrc = fs.readFileSync(
    path.join(root, 'src/components/admin/MasterAdminEmailVerificationCard.tsx'),
    'utf8'
  );
  const logicSrc = fs.readFileSync(
    path.join(root, 'src/lib/masterAdminEmailVerification.ts'),
    'utf8'
  );
  const settingsSrc = fs.readFileSync(
    path.join(root, 'src/components/admin/SettingsSecurityView.tsx'),
    'utf8'
  );

  // Uses Firebase Web SDK sendEmailVerification & reload directly, with no custom redirect URL or input box
  assert.equal(cardSrc.includes("from 'firebase/auth'"), true);
  assert.equal(cardSrc.includes('sendEmailVerification(user)'), true);
  assert.equal(cardSrc.includes('reload(user)'), true);
  assert.equal(cardSrc.includes('actionCodeSettings'), false);
  assert.equal(cardSrc.includes('<input'), false);

  // Never uses Firebase Admin SDK or manually assigns emailVerified = true
  assert.equal(cardSrc.includes('firebase-admin'), false);
  assert.equal(logicSrc.includes('firebase-admin'), false);
  assert.equal(logicSrc.includes('emailVerified = true'), false);
  assert.equal(cardSrc.includes('emailVerified = true'), false);

  // Integrated inside existing SettingsSecurityView
  assert.equal(settingsSrc.includes('MasterAdminEmailVerificationCard'), true);

  // Not referenced anywhere inside Student, Teacher, CR, or GR portal directories
  const isolatedDirs = [
    'src/components/student',
    'src/components/teacher',
    'src/components/cr',
    'src/components/gr',
    'src/components/screens',
  ];
  for (const relDir of isolatedDirs) {
    const absDir = path.join(root, relDir);
    if (!fs.existsSync(absDir)) continue;
    const entries = fs.readdirSync(absDir);
    for (const file of entries) {
      const fullPath = path.join(absDir, file);
      if (!fs.statSync(fullPath).isFile()) continue;
      const content = fs.readFileSync(fullPath, 'utf8');
      assert.equal(
        content.includes('MasterAdminEmailVerificationCard'),
        false,
        `Unexpected MasterAdminEmailVerificationCard reference in ${relDir}/${file}`
      );
      assert.equal(
        content.includes('masterAdminEmailVerification'),
        false,
        `Unexpected masterAdminEmailVerification reference in ${relDir}/${file}`
      );
    }
  }
});
