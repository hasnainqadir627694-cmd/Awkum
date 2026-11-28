import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createServerApp } from '../../../server';

const ROOT = process.cwd();

async function startTestServer(options: Parameters<typeof createServerApp>[0]) {
  const app = await createServerApp({ ...options, skipVite: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Client LoginScreen contains zero hardcoded Master Admin password or UID fallback', () => {
  const loginSrc = fs.readFileSync(
    path.join(ROOT, 'src/components/screens/LoginScreen.tsx'),
    'utf8'
  );
  assert.equal(loginSrc.includes('Hasnainqadir8696'), false, 'Hardcoded Master Admin password must not exist');
  assert.equal(
    loginSrc.includes('97DtWk8axhfWOyi3hZfOcWgS0n92'),
    false,
    'Hardcoded Master Admin UID fallback must not exist'
  );
});

test('Legacy server-teacher-invitations.json artifact is removed and ignored by .gitignore', () => {
  assert.equal(
    fs.existsSync(path.join(ROOT, 'server-teacher-invitations.json')),
    false,
    'Exposed root server-teacher-invitations.json must be deleted'
  );
  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(gitignore.includes('server-*.json'));
  assert.ok(gitignore.includes('*.pem'));
  assert.ok(gitignore.includes('*.key'));
});

test('POST /api/upload rejects unauthenticated callers (401), suspended callers (403), and unsupported MIME types (400)', async () => {
  const srv = await startTestServer({
    verifyCallerOverride: async (req) => {
      const authHeader = req.headers.authorization || '';
      if (authHeader === 'Bearer valid-student') {
        return { uid: 'stu-1', email: 'student@awkum.edu.pk', idToken: 'valid-student' };
      }
      if (authHeader === 'Bearer suspended-user') {
        return { uid: 'stu-sus', email: 'sus@awkum.edu.pk', idToken: 'suspended-user' };
      }
      return null;
    },
    fetchUserOverride: async (uid) => {
      if (uid === 'stu-sus') return { uid, status: 'suspended', role: 'student' };
      return { uid, status: 'active', role: 'student' };
    },
  });

  try {
    // 1. Unauthenticated upload rejected + baseline security headers verified
    const unauthRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileData: 'data:application/pdf;base64,JVBERi0xLjQ=',
        fileName: 'test.pdf',
      }),
    });
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(unauthRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');

    // 2. Suspended user rejected with 403
    const susRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer suspended-user',
      },
      body: JSON.stringify({
        fileData: 'data:application/pdf;base64,JVBERi0xLjQ=',
        fileName: 'test.pdf',
      }),
    });
    assert.equal(susRes.status, 403);

    // 3. Disallowed HTML/SVG MIME type rejected (or 503 if Cloudinary unconfigured; validate when configured)
    const badMimeRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-student',
      },
      body: JSON.stringify({
        fileData: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
        fileName: 'xss.html',
      }),
    });
    assert.ok(
      badMimeRes.status === 400 || badMimeRes.status === 503,
      `Expected 400 or 503 for disallowed HTML upload, got ${badMimeRes.status}`
    );
  } finally {
    await srv.close();
  }
});

test('Client cloudinary upload helper sends Bearer auth and never falls back to broken local blob URLs', () => {
  const cloudinarySrc = fs.readFileSync(path.join(ROOT, 'src/lib/cloudinary.ts'), 'utf8');
  assert.ok(cloudinarySrc.includes('Authorization: `Bearer ${idToken}`'));
  assert.equal(
    cloudinarySrc.includes('URL.createObjectURL'),
    false,
    'uploadToCloudinary must never silently return local blob: URLs on failure'
  );
});

test('Firestore security rules block unverified teacher self-escalation, restrict broad collections, and match pushSubscriptions endpoint', () => {
  const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');

  // Self-registration cannot directly set active teacher without subjectTeacherAssignments proof
  assert.equal(
    rules.includes("request.resource.data.get('role', 'student') in ['student', 'teacher']"),
    false,
    'users create rule must not blindly permit arbitrary teacher creation'
  );
  assert.ok(rules.includes("request.resource.data.get('role', 'student') == 'student'"));
  assert.ok(rules.includes("request.resource.data.get('teacherStatus', 'none') == 'registration_pending_verification'"));

  // Push subscription rule accepts top-level endpoint OR subscription.endpoint
  assert.ok(rules.includes("request.resource.data.subscription.get('endpoint', '') != ''"));

  // Operational collections hardened against open student writes or public reads
  assert.equal(rules.includes('match /notices/{noticeId} {\n      allow read: if true;'), false);
  assert.equal(rules.includes('match /announcements/{announcementId} {\n      allow read: if true;'), false);
  assert.equal(rules.includes('match /students/{studentId} {\n      allow read: if isSignedIn();\n      allow write: if isAdmin() || isSignedIn();'), false);
  assert.equal(rules.includes('match /scheduleDrafts/{draftId} {\n      allow read, write: if isSignedIn();'), false);
  assert.equal(rules.includes('match /scheduleHistory/{historyId} {\n      allow read, write: if isSignedIn();'), false);
  assert.equal(rules.includes('match /roleAuditLogs/{logId} {\n      allow read: if isAdmin() || isSignedIn();'), false);
});

test('index.html allows accessible pinch-to-zoom and AssignmentsScreen avoids raw window.open', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.equal(html.includes('user-scalable=no'), false);
  assert.equal(html.includes('maximum-scale=1.0'), false);

  const assignmentsSrc = fs.readFileSync(
    path.join(ROOT, 'src/components/screens/AssignmentsScreen.tsx'),
    'utf8'
  );
  assert.equal(assignmentsSrc.includes('window.open('), false);
});

test('POST /api/upload enforces role-scoped folders and rejects magic-byte/MIME mismatches deterministically', async () => {
  const srv = await startTestServer({
    verifyCallerOverride: async (req) => {
      const authHeader = req.headers.authorization || '';
      if (authHeader === 'Bearer valid-student') {
        return { uid: 'stu-1', email: 'student@awkum.edu.pk', idToken: 'valid-student' };
      }
      if (authHeader === 'Bearer valid-admin') {
        return { uid: 'adm-1', email: 'hasnainbuilds724656@gmail.com', idToken: 'valid-admin' };
      }
      return null;
    },
    fetchUserOverride: async (uid) => {
      if (uid === 'adm-1') return { uid, status: 'active', role: 'master_admin', roles: ['master_admin'] };
      return { uid, status: 'active', role: 'student', roles: ['student'] };
    },
  });

  try {
    // 1. Student attempting to upload into institutional branding folder is rejected with 403
    const brandingRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-student' },
      body: JSON.stringify({
        fileData: 'data:application/pdf;base64,JVBERi0xLjQK',
        fileName: 'logo.pdf',
        folder: 'awkum_classhub/branding/logos',
      }),
    });
    assert.equal(brandingRes.status, 403);
    const brandingJson = await brandingRes.json();
    assert.equal(brandingJson.code, 'FORBIDDEN_FOLDER');

    // 2. Student attempting to upload into teacher coursework folder is rejected with 403
    const teacherFolderRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-student' },
      body: JSON.stringify({
        fileData: 'data:application/pdf;base64,JVBERi0xLjQK',
        fileName: 'lecture.pdf',
        folder: 'awkum_classhub/assignments',
      }),
    });
    assert.equal(teacherFolderRes.status, 403);

    // 3. Forged PNG data URI containing HTML/script bytes is rejected with 400 INVALID_FILE_SIGNATURE
    const spoofedPngRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-student' },
      body: JSON.stringify({
        fileData: 'data:image/png;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
        fileName: 'fake.png',
        folder: 'awkum_classhub/submissions',
      }),
    });
    assert.equal(spoofedPngRes.status, 400);
    const spoofedJson = await spoofedPngRes.json();
    assert.equal(spoofedJson.code, 'INVALID_FILE_SIGNATURE');

    // 4. Disallowed folder outside allowlist (e.g., profile_images bypass) rejected with 403
    const profileBypassRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin' },
      body: JSON.stringify({
        fileData: 'data:application/pdf;base64,JVBERi0xLjQK',
        fileName: 'avatar.pdf',
        folder: 'awkum_classhub/profile_images/victim_uid',
      }),
    });
    assert.equal(profileBypassRes.status, 403);
  } finally {
    await srv.close();
  }
});

test('Push subscribe ignores spoofed req.body roles/section; push dispatch & broadcast-event enforce strict RBAC scope and relative URLs', async () => {
  const store = new Map<string, Map<string, Record<string, any>>>();
  const ensureCol = (col: string) => {
    let m = store.get(col);
    if (!m) {
      m = new Map();
      store.set(col, m);
    }
    return m;
  };
  ensureCol('users').set('stu_a', {
    uid: 'stu_a',
    email: 'stu.a@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    gender: 'male',
    classId: 'cls_bsse',
    sectionId: 'sec_a',
    assignedClass: 'BSSE - Section A',
    status: 'active',
  });
  ensureCol('users').set('cr_a', {
    uid: 'cr_a',
    email: 'cr.a@awkum.edu.pk',
    role: 'cr',
    roles: ['student', 'cr'],
    isCR: true,
    crStatus: 'active',
    gender: 'male',
    classId: 'cls_bsse',
    sectionId: 'sec_a',
    assignedClass: 'BSSE - Section A',
    status: 'active',
  });
  ensureCol('users').set('stu_b', {
    uid: 'stu_b',
    email: 'stu.b@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    gender: 'female',
    classId: 'cls_bsse',
    sectionId: 'sec_b',
    assignedClass: 'BSSE - Section B',
    status: 'active',
  });
  ensureCol('users').set('teacher_a', {
    uid: 'teacher_a',
    email: 'teacher.a@awkum.edu.pk',
    role: 'teacher',
    roles: ['teacher'],
    teacherStatus: 'active',
    status: 'active',
  });
  ensureCol('users').set('teacher_revoked', {
    uid: 'teacher_revoked',
    email: 'revoked@awkum.edu.pk',
    role: 'teacher',
    roles: ['teacher'],
    teacherStatus: 'revoked',
    status: 'active',
  });
  ensureCol('subjectTeacherAssignments').set('asg_ta_sec_a', {
    id: 'asg_ta_sec_a',
    teacherUid: 'teacher_a',
    teacherEmail: 'teacher.a@awkum.edu.pk',
    subjectId: 'subj_pf_a',
    classId: 'cls_bsse',
    sectionId: 'sec_a',
    assignedClass: 'BSSE - Section A',
    status: 'active',
  });

  const memDb: any = {
    getDoc: async (col: string, id: string) => ensureCol(col).get(id) || null,
    setDoc: async (col: string, id: string, data: Record<string, any>) => {
      ensureCol(col).set(id, { ...data, id });
    },
    listDocs: async (col: string) =>
      Array.from(ensureCol(col).entries()).map(([id, data]) => ({ id, data })),
    queryDocs: async (col: string, filters: Array<{ field: string; value: any }>) =>
      Array.from(ensureCol(col).entries())
        .filter(([, data]) => filters.every((f) => data[f.field] === f.value))
        .map(([id, data]) => ({ id, data })),
    addDoc: async (col: string, data: Record<string, any>) => {
      const id = `doc_${Date.now()}`;
      ensureCol(col).set(id, { ...data, id });
      return id;
    },
    deleteDoc: async (col: string, id: string) => {
      ensureCol(col).delete(id);
    },
    findInvitationByCode: async () => null,
    runTransaction: async (_tok: string, fn: any) => fn(memDb),
  };

  const srv = await startTestServer({
    skipBackgroundScheduler: true,
    notificationDbOverride: memDb,
    classCancellationDbOverride: memDb,
    verifyCallerOverride: async (req) => {
      const uid = String(req.headers['x-test-uid'] || '').trim();
      const email = String(req.headers['x-test-email'] || '').trim();
      if (!uid) return null;
      return { uid, email, emailVerified: true, idToken: `tok_${uid}` };
    },
  });

  try {
    // 1. Student attempts to spoof role:'master_admin' and sectionId:'sec_b' during /api/push/subscribe
    const subRes = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'stu_a',
        'x-test-email': 'stu.a@awkum.edu.pk',
      },
      body: JSON.stringify({
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
          keys: { p256dh: 'test_p256dh_key', auth: 'test_auth_key' },
        },
        role: 'master_admin',
        roles: ['master_admin', 'teacher', 'cr'],
        sectionId: 'sec_b',
        assignedClass: 'BSSE - Section B',
        gender: 'female',
      }),
    });
    assert.equal(subRes.status, 200);
    const savedSubs = Array.from(ensureCol('pushSubscriptions').values());
    assert.equal(savedSubs.length, 1);
    assert.equal(savedSubs[0].role, 'student');
    assert.deepEqual(savedSubs[0].roles, ['student']);
    assert.equal(savedSubs[0].sectionId, 'sec_a');
    assert.equal(savedSubs[0].assignedClass, 'BSSE - Section A');
    assert.equal(savedSubs[0].gender, 'male');

    // 2. CR of Section A cannot dispatch push notifications to Section B (403)
    const crossSecCrPush = await fetch(`${srv.baseUrl}/api/push/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'cr_a',
        'x-test-email': 'cr.a@awkum.edu.pk',
      },
      body: JSON.stringify({
        category: 'announcements',
        title: 'Cross Section Attempt',
        body: 'Should be blocked',
        sectionId: 'sec_b',
        targetClass: 'BSSE - Section B',
      }),
    });
    assert.equal(crossSecCrPush.status, 403);

    // 3. CR of Section A cannot broadcast via /api/notifications/broadcast-event to Section B student UID (403)
    const crossUidBroadcast = await fetch(`${srv.baseUrl}/api/notifications/broadcast-event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'cr_a',
        'x-test-email': 'cr.a@awkum.edu.pk',
      },
      body: JSON.stringify({
        category: 'announcements',
        title: 'Cross UID Attempt',
        body: 'Should be blocked',
        recipientUids: ['stu_b'],
      }),
    });
    assert.equal(crossUidBroadcast.status, 403);

    // 4. Teacher assigned to Section A cannot broadcast to Section B or globally without scope (403)
    const crossSecTeacher = await fetch(`${srv.baseUrl}/api/push/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'teacher_a',
        'x-test-email': 'teacher.a@awkum.edu.pk',
      },
      body: JSON.stringify({
        category: 'announcements',
        title: 'Wrong Section',
        body: 'Should be blocked',
        sectionId: 'sec_b',
      }),
    });
    assert.equal(crossSecTeacher.status, 403);

    const globalTeacher = await fetch(`${srv.baseUrl}/api/push/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'teacher_a',
        'x-test-email': 'teacher.a@awkum.edu.pk',
      },
      body: JSON.stringify({
        category: 'announcements',
        title: 'Global Blast',
        body: 'Should be blocked',
      }),
    });
    assert.equal(globalTeacher.status, 403);

    // 5. External phishing URL rejected by /api/push/dispatch (400 INVALID_NOTIFICATION_URL)
    const phishingUrlRes = await fetch(`${srv.baseUrl}/api/push/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'cr_a',
        'x-test-email': 'cr.a@awkum.edu.pk',
      },
      body: JSON.stringify({
        category: 'announcements',
        title: 'External Link',
        body: 'Should be blocked',
        sectionId: 'sec_a',
        url: 'https://evil.example/phish',
      }),
    });
    assert.equal(phishingUrlRes.status, 400);
    const phishingJson = await phishingUrlRes.json();
    assert.equal(phishingJson.code, 'INVALID_NOTIFICATION_URL');

    // 6. Revoked teacher rejected by /api/push/dispatch AND /api/class-cancellations/teacher/today (403)
    const revokedPush = await fetch(`${srv.baseUrl}/api/push/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'teacher_revoked',
        'x-test-email': 'revoked@awkum.edu.pk',
      },
      body: JSON.stringify({
        category: 'announcements',
        title: 'Revoked Teacher',
        body: 'Should be blocked',
        sectionId: 'sec_a',
      }),
    });
    assert.equal(revokedPush.status, 403);

    const revokedCancel = await fetch(`${srv.baseUrl}/api/class-cancellations/teacher/today`, {
      method: 'GET',
      headers: {
        'x-test-uid': 'teacher_revoked',
        'x-test-email': 'revoked@awkum.edu.pk',
      },
    });
    assert.equal(revokedCancel.status, 403);
  } finally {
    await srv.close();
  }
});

test('Static RBAC & Defense-in-Depth Invariants: firestore.rules, public/sw.js, and App.tsx session hardening', () => {
  const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
  const swJs = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  const appTsx = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');

  // 1. firestore.rules: no unauthenticated users oracle, verified admin email, proof-backed teacherAssignments create,
  //    student submission isolation, section-scoped CR/GR writes, restricted student notifications, subject-checked cancellations
  assert.equal(rules.includes('allow get: if resource == null ||'), false);
  assert.ok(rules.includes("request.auth.token.email_verified == true"));
  assert.ok(rules.includes('function isRepForDoc(docData)'));
  assert.equal(
    rules.includes('match /submissions/{submissionId} {\n      allow read: if isSignedIn() && isActiveAccount();'),
    false
  );
  assert.equal(
    rules.includes('match /attendanceSessions/{sessionId} {\n      allow read: if isSignedIn() && isActiveAccount();'),
    false
  );
  assert.equal(rules.includes('allow create: if isSignedIn() && isActiveAccount();'), false);
  const excSection = rules.slice(
    rules.indexOf('match /classScheduleExceptions/{exceptionId}'),
    rules.indexOf('match /notificationOutbox/{eventId}')
  );
  assert.ok(excSection.includes('isTeacherAssignedToSubject('));

  // 2. Service worker strictly blocks non-relative / cross-origin notification click URLs
  assert.ok(swJs.includes("!clean.startsWith('/') || clean.startsWith('//')"));
  assert.ok(swJs.includes('resolved.origin !== self.location.origin'));

  // 3. App.tsx no longer calls resolveUserRole from unauthenticated localStorage session
  assert.equal(
    appTsx.includes('resolveUserRole(parsed.email, undefined, parsed.uid)'),
    false,
    'Unauthenticated online localStorage must never invoke resolveUserRole into privileged portals'
  );
});
