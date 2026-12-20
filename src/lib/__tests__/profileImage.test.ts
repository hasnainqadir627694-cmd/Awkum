import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {
  MAX_SOURCE_IMAGE_BYTES,
  MAX_OPTIMIZED_IMAGE_BYTES,
  TARGET_AVATAR_DIMENSION,
  MIN_AVATAR_DIMENSION,
  HIGH_QUALITY_WEBP_QUALITIES,
  computeAvatarOutputDimension,
  detectImageMagicBytes,
  validateProfileImageFileMeta,
  buildProfileImageCloudinaryTarget,
  isValidProfileImagePublicIdForUid,
  extractProfileImageOwnerUid,
  isNextVersionValid,
  evaluateProfileImageVisibility,
  canViewerSeeStudentProfileImage,
} from '../profileImagePolicy';
import {
  computeDraggedCropOffsets,
  computeSquareCropRect,
  validateCloudinaryUploadResponse,
} from '../profileImageService';
import { AdminUser } from '../../data/adminData';
import { createServerApp } from '../../../server';

const jpegMagic = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const pngMagic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const webpMagic = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const svgPayload = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const htmlPayload = new TextEncoder().encode('<!DOCTYPE html><html><body>fake</body></html>');

test('detectImageMagicBytes accepts genuine JPEG, PNG, and WebP headers only', () => {
  assert.equal(detectImageMagicBytes(jpegMagic), 'image/jpeg');
  assert.equal(detectImageMagicBytes(pngMagic), 'image/png');
  assert.equal(detectImageMagicBytes(webpMagic), 'image/webp');
  assert.equal(detectImageMagicBytes(svgPayload), null);
  assert.equal(detectImageMagicBytes(htmlPayload), null);
  assert.equal(detectImageMagicBytes(new Uint8Array([0xff, 0xd8])), null);
});

test('validateProfileImageFileMeta enforces size, MIME, extension, and header integrity', () => {
  assert.equal(
    validateProfileImageFileMeta({ name: 'avatar.jpg', type: 'image/jpeg', size: 2048, bytes: jpegMagic }).valid,
    true
  );
  assert.equal(
    validateProfileImageFileMeta({ name: 'avatar.png', type: 'image/png', size: 4096, bytes: pngMagic }).valid,
    true
  );
  assert.equal(
    validateProfileImageFileMeta({ name: 'avatar.webp', type: 'image/webp', size: 1024, bytes: webpMagic }).valid,
    true
  );

  // Empty file & > 5 MB file rejected
  assert.equal(
    validateProfileImageFileMeta({ name: 'empty.jpg', type: 'image/jpeg', size: 0, bytes: jpegMagic }).valid,
    false
  );
  assert.equal(
    validateProfileImageFileMeta({
      name: 'huge.jpg',
      type: 'image/jpeg',
      size: MAX_SOURCE_IMAGE_BYTES + 1,
      bytes: jpegMagic,
    }).valid,
    false
  );

  // SVG / script spoofing rejected
  assert.equal(
    validateProfileImageFileMeta({
      name: 'malicious.svg',
      type: 'image/svg+xml',
      size: svgPayload.length,
      bytes: svgPayload,
    }).valid,
    false
  );
  assert.equal(
    validateProfileImageFileMeta({
      name: 'spoof.jpg',
      type: 'image/jpeg',
      size: svgPayload.length,
      bytes: svgPayload,
    }).valid,
    false
  );
  assert.equal(
    validateProfileImageFileMeta({
      name: 'mismatch.jpg',
      type: 'image/jpeg',
      size: pngMagic.length,
      bytes: pngMagic,
    }).valid,
    false
  );
});

test('buildProfileImageCloudinaryTarget enforces UID-bound publicIds and blocks path traversal', () => {
  const target = buildProfileImageCloudinaryTarget('uid_student_123', 1730000123456);
  assert.equal(target.folder, 'awkum_classhub/profile_images/uid_student_123');
  assert.equal(target.publicId, 'avatar_1730000123456');
  assert.equal(
    target.fullPublicId,
    'awkum_classhub/profile_images/uid_student_123/avatar_1730000123456'
  );
  assert.equal(isValidProfileImagePublicIdForUid(target.fullPublicId, 'uid_student_123'), true);
  assert.equal(isValidProfileImagePublicIdForUid(target.fullPublicId, 'uid_other'), false);
  assert.equal(extractProfileImageOwnerUid(target.fullPublicId), 'uid_student_123');

  assert.throws(() => buildProfileImageCloudinaryTarget('../otherUid', 1));
  assert.throws(() => buildProfileImageCloudinaryTarget('a/b', 1));
  assert.throws(() => buildProfileImageCloudinaryTarget('uid_1', 0));
  assert.throws(() => buildProfileImageCloudinaryTarget('uid_1', -3));
});

test('computeSquareCropRect computes centered and zoomed square regions accurately', () => {
  const centered = computeSquareCropRect(1600, 1200, { zoom: 1, offsetX: 0, offsetY: 0 });
  assert.equal(centered.sSize, 1200);
  assert.equal(centered.sx, 200);
  assert.equal(centered.sy, 0);

  const zoomed = computeSquareCropRect(1000, 1000, { zoom: 2, offsetX: 0, offsetY: 0 });
  assert.equal(zoomed.sSize, 500);
  assert.equal(zoomed.sx, 250);
  assert.equal(zoomed.sy, 250);
});

test('computeDraggedCropOffsets clamps pointer deltas and ProfileImageModal avoids reading dragStartRef inside setCrop updaters', () => {
  const moved = computeDraggedCropOffsets({ x: 100, y: 100, offsetX: 0.2, offsetY: -0.1 }, 154, 46, 240);
  assert.ok(Math.abs(moved.offsetX - 0.7) < 1e-6);
  assert.ok(Math.abs(moved.offsetY - (-0.6)) < 1e-6);

  const clamped = computeDraggedCropOffsets({ x: 0, y: 0, offsetX: 0.9, offsetY: -0.9 }, 500, -500, 240);
  assert.equal(clamped.offsetX, 1);
  assert.equal(clamped.offsetY, -1);

  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/screens/ProfileImageModal.tsx'),
    'utf8'
  );
  const moveStart = modalSrc.indexOf('const handlePointerMove');
  const moveEnd = modalSrc.indexOf('const handlePointerUp');
  assert.ok(moveStart !== -1 && moveEnd > moveStart);
  const moveBlock = modalSrc.slice(moveStart, moveEnd);
  const setCropMatch = moveBlock.match(/setCrop\([\s\S]*?\)\);/);
  assert.ok(setCropMatch, 'Expected setCrop call inside handlePointerMove');
  // Regression guard: dragStartRef.current must never be read inside a deferred setCrop((prev) => ...) updater
  assert.equal(setCropMatch[0].includes('dragStartRef'), false);
});

test('validateCloudinaryUploadResponse validates required asset fields and rejects malformed/error payloads', () => {
  const expectedPublicId = 'awkum_classhub/profile_images/uid_student_a/avatar_1001';
  const valid = validateCloudinaryUploadResponse(
    {
      public_id: expectedPublicId,
      asset_id: 'asset_abc123',
      version: 1731500001,
      format: 'webp',
      resource_type: 'image',
      bytes: 142300,
      secure_url: 'https://res.cloudinary.com/ehc1fewm/image/authenticated/s--x--/v1731500001/awkum_classhub/profile_images/uid_student_a/avatar_1001.webp',
    },
    expectedPublicId
  );

  assert.equal(valid.publicId, expectedPublicId);
  assert.equal(valid.assetId, 'asset_abc123');
  assert.equal(valid.format, 'webp');
  assert.equal(valid.bytes, 142300);

  assert.throws(() =>
    validateCloudinaryUploadResponse({ error: { message: 'Invalid signature' } }, expectedPublicId)
  );
  assert.throws(() =>
    validateCloudinaryUploadResponse(
      {
        public_id: 'awkum_classhub/profile_images/wrong_uid/avatar_1',
        asset_id: 'a1',
        version: 123,
        format: 'webp',
        resource_type: 'image',
        bytes: 1000,
        secure_url: 'https://example.com/a.webp',
      },
      expectedPublicId
    )
  );
  assert.throws(() =>
    validateCloudinaryUploadResponse(
      {
        public_id: expectedPublicId,
        asset_id: '',
        version: 123,
        format: 'webp',
        resource_type: 'image',
        bytes: 1000,
        secure_url: 'https://example.com/a.webp',
      },
      expectedPublicId
    )
  );
  assert.throws(() =>
    validateCloudinaryUploadResponse(
      {
        public_id: expectedPublicId,
        asset_id: 'a1',
        version: 123,
        format: 'pdf',
        resource_type: 'raw',
        bytes: 1000,
        secure_url: 'https://example.com/a.pdf',
      },
      expectedPublicId
    )
  );
});

test('isNextVersionValid prevents stale older versions from overwriting newer uploads', () => {
  assert.equal(isNextVersionValid(null, 100), true);
  assert.equal(isNextVersionValid(undefined, 100), true);
  assert.equal(isNextVersionValid(100, 101), true);
  assert.equal(isNextVersionValid(100, 100), false);
  assert.equal(isNextVersionValid(100, 99), false);
  assert.equal(isNextVersionValid(100, 0), false);
});

// Sample identities for RBAC privacy matrix
const studentA: Partial<AdminUser> = {
  uid: 'uid_student_a',
  id: 'uid_student_a',
  name: 'Ayesha Khan',
  email: 'ayesha@awkum.edu.pk',
  role: 'student',
  roles: ['student'],
  status: 'active',
  assignedClass: 'BSSE 1A',
  profileImage: {
    publicId: 'awkum_classhub/profile_images/uid_student_a/avatar_1001',
    assetId: 'asset_student_a',
    version: 1001,
    cloudinaryVersion: 1731500001,
    format: 'webp',
    bytes: 42000,
    storageProvider: 'cloudinary',
    updatedAt: '2026-11-10T10:00:00.000Z',
  },
};

const studentB: Partial<AdminUser> = {
  uid: 'uid_student_b',
  id: 'uid_student_b',
  name: 'Bilal Ahmad',
  email: 'bilal@awkum.edu.pk',
  role: 'student',
  roles: ['student'],
  status: 'active',
  assignedClass: 'BSSE 1A',
};

const activeCRSameClass: Partial<AdminUser> = {
  uid: 'uid_cr_1a',
  id: 'uid_cr_1a',
  name: 'Hamza Ali',
  email: 'hamza.cr@awkum.edu.pk',
  role: 'cr',
  roles: ['student', 'cr'],
  isCR: true,
  crStatus: 'active',
  status: 'active',
  assignedClass: 'BSSE 1A',
};

const activeCROtherClass: Partial<AdminUser> = {
  uid: 'uid_cr_3a',
  id: 'uid_cr_3a',
  name: 'Zainab Tariq',
  email: 'zainab.cr@awkum.edu.pk',
  role: 'cr',
  roles: ['student', 'cr'],
  isCR: true,
  crStatus: 'active',
  status: 'active',
  assignedClass: 'BSCS 3A',
};

const revokedCRSameClass: Partial<AdminUser> = {
  uid: 'uid_cr_revoked',
  id: 'uid_cr_revoked',
  name: 'Former CR',
  email: 'former.cr@awkum.edu.pk',
  role: 'student',
  roles: ['student'],
  isCR: false,
  crStatus: 'revoked',
  status: 'active',
  assignedClass: 'BSSE 1A',
};

const activeTeacherScoped: Partial<AdminUser> = {
  uid: 'uid_teacher_1',
  id: 'uid_teacher_1',
  name: 'Dr.Tariq',
  email: 'tariq@awkum.edu.pk',
  role: 'teacher',
  roles: ['teacher'],
  teacherStatus: 'active',
  status: 'active',
  assignedSubjects: ['SE-101'],
  assignedClasses: ['BSSE 1A'],
};

const revokedTeacher: Partial<AdminUser> = {
  uid: 'uid_teacher_revoked',
  id: 'uid_teacher_revoked',
  name: 'Revoked Teacher',
  email: 'revoked.teacher@awkum.edu.pk',
  role: 'teacher',
  roles: ['teacher'],
  teacherStatus: 'revoked',
  status: 'active',
  assignedSubjects: ['SE-101'],
  assignedClasses: ['BSSE 1A'],
};

const masterAdmin: Partial<AdminUser> = {
  uid: 'uid_admin',
  id: 'uid_admin',
  name: 'Master Admin',
  email: 'hasnainbuilds724656@gmail.com',
  role: 'master_admin',
  roles: ['master_admin'],
  status: 'active',
};

test('Staff-Only + Owner visibility policy enforces strict student privacy', () => {
  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: studentA,
      target: studentA,
      portalContext: 'student_portal',
    }),
    { allowed: true, reason: 'owner' }
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: studentB,
      target: studentA,
      portalContext: 'student_portal',
    }),
    { allowed: false, reason: 'denied_student_to_student' }
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: activeCRSameClass,
      target: studentA,
      portalContext: 'student_portal',
    }),
    { allowed: false, reason: 'denied_student_to_student' }
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: activeCRSameClass,
      target: studentA,
      portalContext: 'cr_portal',
    }),
    { allowed: true, reason: 'cr_scoped' }
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: activeCROtherClass,
      target: studentA,
      portalContext: 'cr_portal',
    }),
    { allowed: false, reason: 'denied_out_of_scope' }
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: revokedCRSameClass,
      target: studentA,
      portalContext: 'cr_portal',
    }),
    { allowed: false, reason: 'denied_revoked_staff' }
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: activeTeacherScoped,
      target: { ...studentA, subjectIds: ['SE-101'] },
      portalContext: 'teacher_portal',
      teacherSubjects: [{ id: 'SE-101', assignedClass: 'BSSE 1A', status: 'Assigned' }],
    }),
    { allowed: true, reason: 'teacher_scoped' }
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: activeTeacherScoped,
      target: { uid: 'uid_other', email: 'other@awkum.edu.pk', assignedClass: 'BSCS 7B' },
      portalContext: 'teacher_portal',
      teacherSubjects: [{ id: 'SE-101', assignedClass: 'BSSE 1A', status: 'Assigned' }],
    }),
    { allowed: false, reason: 'denied_out_of_scope' }
  );

  assert.equal(
    canViewerSeeStudentProfileImage({
      viewer: { ...activeTeacherScoped, assignedSubjects: [], assignedClasses: [] },
      target: studentA,
      portalContext: 'teacher_portal',
      teacherSubjects: [],
    }),
    false
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: revokedTeacher,
      target: studentA,
      portalContext: 'teacher_portal',
      teacherSubjects: [{ id: 'SE-101', assignedClass: 'BSSE 1A', status: 'Assigned' }],
    }),
    { allowed: false, reason: 'denied_revoked_staff' }
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: masterAdmin,
      target: studentA,
      portalContext: 'admin_portal',
    }),
    { allowed: true, reason: 'admin' }
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: { ...activeCRSameClass, status: 'suspended' },
      target: studentA,
      portalContext: 'cr_portal',
    }),
    { allowed: false, reason: 'denied_suspended' }
  );

  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: null,
      target: studentA,
      portalContext: 'admin_portal',
    }),
    { allowed: false, reason: 'denied_unauthenticated' }
  );
});

test('Firestore security rules enforce Cloudinary metadata schema and RBAC read restrictions', () => {
  const root = process.cwd();
  const firestoreRules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');

  assert.match(firestoreRules, /function isActiveTeacher\(\)/);
  assert.match(firestoreRules, /function isActiveCR\(\)/);
  assert.match(firestoreRules, /function validProfileImageValue\(val, expectedUid\)/);
  assert.match(firestoreRules, /function validProfileImageUpdate\(expectedUid\)/);
  assert.match(firestoreRules, /val\.storageProvider == 'cloudinary'/);
  assert.match(firestoreRules, /awkum_classhub\/profile_images\//);
  assert.ok(firestoreRules.includes(String(MAX_OPTIMIZED_IMAGE_BYTES)));
  const validProfileImageValueMatch = firestoreRules.match(
    /function validProfileImageValue\(val, expectedUid\)\s*\{[\s\S]*?\n\s*\}/
  );
  assert.ok(validProfileImageValueMatch, 'validProfileImageValue helper must exist');
  assert.doesNotMatch(validProfileImageValueMatch[0], /'secureUrl'|'url'/);
  assert.match(
    firestoreRules,
    /allow list:\s*if isSignedIn\(\) && \(\s*isAdmin\(\) \|\|\s*isActiveTeacher\(\) \|\|\s*isActiveRep\(\) \|\|\s*resource\.data\.uid == request\.auth\.uid/
  );
  assert.match(
    firestoreRules,
    /request\.resource\.data\.profileImage\.version > resource\.data\.profileImage\.version/
  );
});

test('Source files contain zero Firebase Storage imports and zero Unsplash avatar URLs', () => {
  const srcRoot = path.join(process.cwd(), 'src');
  const offendingUnsplash: string[] = [];
  const offendingStorageImports: string[] = [];

  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__') continue;
        walk(fullPath);
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        const content = fs.readFileSync(fullPath, 'utf8');
        if (/['"]https:\/\/images\.unsplash\.com/.test(content)) {
          offendingUnsplash.push(path.relative(process.cwd(), fullPath));
        }
        if (/firebase\/storage/.test(content)) {
          offendingStorageImports.push(path.relative(process.cwd(), fullPath));
        }
      }
    }
  }

  walk(srcRoot);
  assert.deepEqual(offendingUnsplash, []);
  assert.deepEqual(offendingStorageImports, []);
});

test('Backend API enforces auth, RBAC visibility, signed Cloudinary config, and never exposes secrets', async () => {
  const usersByUid: Record<string, Partial<AdminUser>> = {
    uid_student_a: studentA,
    uid_student_b: studentB,
    uid_cr_3a: activeCROtherClass,
    uid_teacher_revoked: revokedTeacher,
  };

  let activeCallerUid: string | null = null;
  const app = await createServerApp({
    skipVite: true,
    verifyCallerOverride: async (req) => {
      if (!activeCallerUid) return null;
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
      const u = usersByUid[activeCallerUid];
      return {
        uid: activeCallerUid,
        email: u?.email || `${activeCallerUid}@awkum.edu.pk`,
        idToken: 'test-token',
      };
    },
    fetchUserOverride: async (uid) => usersByUid[uid] || null,
    fetchSubjectsOverride: async () => [
      { id: 'SE-101', assignedClass: 'BSSE 1A', status: 'Assigned' },
    ],
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const prevKey = process.env.CLOUDINARY_API_KEY;
  const prevSecret = process.env.CLOUDINARY_API_SECRET;
  const prevCloud = process.env.CLOUDINARY_CLOUD_NAME;

  try {
    // 1. Health endpoint reports sanitized status without secrets
    delete process.env.CLOUDINARY_API_KEY;
    delete process.env.CLOUDINARY_API_SECRET;
    process.env.CLOUDINARY_CLOUD_NAME = 'ehc1fewm';

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson: any = await healthRes.json();
    assert.equal(healthJson.status, 'healthy');
    assert.equal(healthJson.cloudinary.configured, false);
    assert.equal(JSON.stringify(healthJson).includes('apiSecret'), false);

    // 2. Unauthenticated callers receive 401
    activeCallerUid = null;
    const unauthSig = await fetch(`${baseUrl}/api/profile-image/signature`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1000, contentType: 'image/webp', bytes: 50000 }),
    });
    assert.equal(unauthSig.status, 401);

    const unauthView = await fetch(`${baseUrl}/api/profile-image/view/uid_student_a`);
    assert.equal(unauthView.status, 401);

    // 3. Missing Cloudinary server credentials fails fast with 503 (no indefinite hang / fake success)
    activeCallerUid = 'uid_student_a';
    const noCredsSig = await fetch(`${baseUrl}/api/profile-image/signature`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-token',
      },
      body: JSON.stringify({ version: 1002, contentType: 'image/webp', bytes: 120000 }),
    });
    assert.equal(noCredsSig.status, 503);
    const noCredsJson: any = await noCredsSig.json();
    assert.equal(noCredsJson.code, 'CLOUDINARY_NOT_CONFIGURED');

    // 4. Configured server generates authenticated Cloudinary signature without exposing API secret
    process.env.CLOUDINARY_API_KEY = 'demo_api_key';
    process.env.CLOUDINARY_API_SECRET = 'super_secret_do_not_expose';

    const signedRes = await fetch(`${baseUrl}/api/profile-image/signature`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-token',
      },
      body: JSON.stringify({ version: 1002, contentType: 'image/webp', bytes: 120000 }),
    });
    assert.equal(signedRes.status, 200);
    const signedJson: any = await signedRes.json();
    assert.equal(signedJson.type, 'authenticated');
    assert.equal(signedJson.folder, 'awkum_classhub/profile_images/uid_student_a');
    assert.equal(signedJson.publicId, 'avatar_1002');
    assert.equal(typeof signedJson.signature, 'string');
    assert.equal(signedJson.signature.length, 40);
    assert.equal(JSON.stringify(signedJson).includes('super_secret_do_not_expose'), false);

    // 5. Another student cannot view Student A's photo (403 Forbidden)
    activeCallerUid = 'uid_student_b';
    const otherStudentView = await fetch(
      `${baseUrl}/api/profile-image/view/uid_student_a?portal=cr_portal`,
      { headers: { Authorization: 'Bearer test-token' } }
    );
    assert.equal(otherStudentView.status, 403);

    // 6. Out-of-scope CR cannot view Student A's photo (403 Forbidden)
    activeCallerUid = 'uid_cr_3a';
    const otherCrView = await fetch(
      `${baseUrl}/api/profile-image/view/uid_student_a?portal=cr_portal`,
      { headers: { Authorization: 'Bearer test-token' } }
    );
    assert.equal(otherCrView.status, 403);

    // 7. Revoked teacher cannot view Student A's photo (403 Forbidden)
    activeCallerUid = 'uid_teacher_revoked';
    const revokedTeacherView = await fetch(
      `${baseUrl}/api/profile-image/view/uid_student_a?portal=teacher_portal`,
      { headers: { Authorization: 'Bearer test-token' } }
    );
    assert.equal(revokedTeacherView.status, 403);

    // 8. Cleanup refuses cross-UID deletion (403) and refuses deleting currently active Firestore asset (409)
    activeCallerUid = 'uid_student_b';
    const crossCleanup = await fetch(`${baseUrl}/api/profile-image/cleanup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-token',
      },
      body: JSON.stringify({
        publicId: 'awkum_classhub/profile_images/uid_student_a/avatar_1001',
      }),
    });
    assert.equal(crossCleanup.status, 403);

    activeCallerUid = 'uid_student_a';
    const activeAssetCleanup = await fetch(`${baseUrl}/api/profile-image/cleanup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-token',
      },
      body: JSON.stringify({
        publicId: 'awkum_classhub/profile_images/uid_student_a/avatar_1001',
      }),
    });
    assert.equal(activeAssetCleanup.status, 409);
  } finally {
    if (prevKey === undefined) delete process.env.CLOUDINARY_API_KEY;
    else process.env.CLOUDINARY_API_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.CLOUDINARY_API_SECRET;
    else process.env.CLOUDINARY_API_SECRET = prevSecret;
    if (prevCloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME;
    else process.env.CLOUDINARY_CLOUD_NAME = prevCloud;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('High-quality WebP policy targets up to 1024px at 90-92% quality within 512 KB cap', () => {
  assert.equal(TARGET_AVATAR_DIMENSION, 1024);
  assert.equal(MIN_AVATAR_DIMENSION, 256);
  assert.equal(MAX_OPTIMIZED_IMAGE_BYTES, 512 * 1024);
  assert.deepEqual([...HIGH_QUALITY_WEBP_QUALITIES], [0.92, 0.9, 0.86]);

  assert.equal(computeAvatarOutputDimension(3000), 1024);
  assert.equal(computeAvatarOutputDimension(1024), 1024);
  assert.equal(computeAvatarOutputDimension(800), 800);
  assert.equal(computeAvatarOutputDimension(120), 256);
});

test('ProfileImageModal closes immediately on Save without progress bar and queues background CDN upload', () => {
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/screens/ProfileImageModal.tsx'),
    'utf8'
  );

  assert.match(modalSrc, /enqueueBackgroundProfileImageUpload\(/);
  assert.match(modalSrc, /onSaved\(optimisticMetadata\)/);
  assert.match(modalSrc, /onClose\(\)/);
  assert.doesNotMatch(modalSrc, /role="progressbar"|Cancel Upload|progressPct|isUploading/);
});

test('PWA persistence: profileImageService & UserAvatar wait for Auth readiness, cache in scoped IndexedDB, and sync cleanly', () => {
  const serviceSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/lib/profileImageService.ts'),
    'utf8'
  );
  const avatarSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/common/UserAvatar.tsx'),
    'utf8'
  );
  const offlineCacheSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/lib/offlineCacheService.ts'),
    'utf8'
  );

  assert.match(serviceSrc, /waitForAuthReadiness/);
  assert.match(serviceSrc, /awkum_avatar_blob_cache_v1/);
  assert.match(serviceSrc, /subscribeToAvatarUpdates/);
  assert.match(serviceSrc, /subscribeToBackgroundUploadNotices/);
  assert.match(serviceSrc, /subscribeToProfileImageSync/);
  assert.match(serviceSrc, /activeUploadControllers/);

  assert.match(avatarSrc, /subscribeToAvatarUpdates/);
  assert.match(avatarSrc, /peekCachedAvatarUrl/);
  assert.doesNotMatch(avatarSrc, /onSnapshot|getDoc|firebase\/firestore/);

  assert.match(offlineCacheSrc, /profileImage\?:\s*ProfileImageMetadata\s*\|\s*null/);
});

test('All four portals wire instant background profile image sync, offline profileImage retention, and global toast host', () => {
  const root = process.cwd();
  const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const studentProfileSrc = fs.readFileSync(path.join(root, 'src/components/screens/ProfileScreen.tsx'), 'utf8');
  const teacherProfileSrc = fs.readFileSync(path.join(root, 'src/components/teacher/TeacherProfileView.tsx'), 'utf8');
  const crProfileSrc = fs.readFileSync(path.join(root, 'src/components/cr/CRProfileView.tsx'), 'utf8');
  const adminSettingsSrc = fs.readFileSync(path.join(root, 'src/components/admin/SettingsSecurityView.tsx'), 'utf8');

  assert.match(appSrc, /ProfileImageToastHost/);
  assert.match(appSrc, /subscribeToProfileImageSync/);
  assert.match(appSrc, /profileImage:\s*cachedSession\.profileImage\s*\?\?\s*null/);
  assert.match(appSrc, /profileImage:\s*currentUser\.profileImage\s*\?\?\s*null/);

  assert.match(crProfileSrc, /ProfileImageModal/);
  assert.match(crProfileSrc, /portalContext="cr_portal"/);
  assert.match(adminSettingsSrc, /ProfileImageModal/);
  assert.match(adminSettingsSrc, /portalContext="admin_portal"/);
  assert.match(teacherProfileSrc, /subscribeToProfileImageSync/);
  assert.doesNotMatch(studentProfileSrc, /Your profile photo has been updated successfully\./);
});

