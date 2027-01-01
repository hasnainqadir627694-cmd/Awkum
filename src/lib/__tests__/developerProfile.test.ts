import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createServerApp } from '../../../server';
import {
  DEVELOPER_TEAM_MEMBERS_COLLECTION,
  DeveloperTeamMemberSource,
  INITIAL_DEVELOPER_PROFILE,
  MAX_TEAM_MEMBERS,
  STATIC_DEVELOPER_PORTRAIT_PATH,
  TEAM_MEMBER_UPLOAD_FOLDER,
  buildSortedPublicTeamProjection,
  cloneDeveloperProfile,
  hasDeveloperProfileChanges,
  isApprovedCloudinaryUrl,
  isApprovedPublicSocialUrl,
  isSafeHttpUrl,
  isSafeTeamImageUrl,
  parseDeveloperProfileDocument,
  parsePublicTeamProjection,
  projectPublicTeamMember,
  validateAndSanitizeDeveloperProfile,
  validateAndSanitizeTeamMemberInput,
} from '../developerProfilePolicy';
import {
  archiveAdminTeamMember,
  createAdminTeamMember,
  fetchAdminTeamMembers,
  fetchDeveloperProfile,
  invalidateDeveloperProfileCache,
  reorderAdminTeamMembers,
  saveDeveloperProfile,
  updateAdminTeamMember,
} from '../developerProfileService';
import { uploadTeamMemberWebpImage } from '../teamMemberImageService';
import { PROTECTED_COLLECTIONS } from '../systemResetPolicy';
import { getPathFromRouteState, getRouteStateFromPath } from '../routeService';
import { setSharedCacheUserScope } from '../firestoreSharedCache';

const ROOT = process.cwd();

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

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

test('Developer Profile (1): All four portals (Student, Teacher, CR, GR) open the same shared lazy DeveloperProfileView with Code2 icon', () => {
  const appSrc = readSource('src/App.tsx');
  const sideDrawerSrc = readSource('src/components/common/SideDrawer.tsx');
  const desktopSidebarSrc = readSource('src/components/common/StudentDesktopSidebar.tsx');
  const crDrawerSrc = readSource('src/components/cr/CRSideDrawer.tsx');
  const crLayoutSrc = readSource('src/components/cr/CRLayout.tsx');
  const teacherLayoutSrc = readSource('src/components/teacher/TeacherLayout.tsx');
  const settingsSrc = readSource('src/components/admin/SettingsSecurityView.tsx');
  const adminLayoutSrc = readSource('src/components/admin/AdminLayout.tsx');

  // Shared DeveloperProfileView is never statically imported in Student/CR/GR/Teacher bundles
  assert.equal(/import\s*\{[^}]*DeveloperProfileView[^}]*\}\s*from/.test(appSrc), false);
  assert.equal(/import\s*\{[^}]*DeveloperProfileView[^}]*\}\s*from/.test(crLayoutSrc), false);
  assert.equal(/import\s*\{[^}]*DeveloperProfileView[^}]*\}\s*from/.test(teacherLayoutSrc), false);
  assert.equal(/import\s*\{[^}]*DeveloperProfileManager[^}]*\}\s*from/.test(settingsSrc), false);

  // Lazy-loaded with React.lazy + Suspense across portals and Admin Settings
  assert.ok(appSrc.includes("import('./components/common/DeveloperProfileView')"));
  assert.ok(crLayoutSrc.includes("import('../common/DeveloperProfileView')"));
  assert.ok(teacherLayoutSrc.includes("import('../common/DeveloperProfileView')"));
  assert.ok(settingsSrc.includes("import('./DeveloperProfileManager')"));

  // Never preloaded inside preloadPortalBundleForRole so Student initial bundle stays slim
  const preloadMatch = appSrc.match(/function preloadPortalBundleForRole[\s\S]*?\n\}/);
  assert.ok(preloadMatch);
  assert.equal(preloadMatch[0].includes('DeveloperProfileView'), false);

  // Navigation label "About Developer" and Lucide Code2 icon exist across all four portals
  assert.ok(sideDrawerSrc.includes('About Developer') && sideDrawerSrc.includes('Code2'));
  assert.ok(desktopSidebarSrc.includes('About Developer') && desktopSidebarSrc.includes('Code2'));
  assert.ok(crDrawerSrc.includes('About Developer') && crDrawerSrc.includes('Code2'));
  assert.ok(teacherLayoutSrc.includes('About Developer') && teacherLayoutSrc.includes('Code2'));

  // CRLayout serves both CR and GR modes via repShortLabel & representativeMode
  assert.ok(crLayoutSrc.includes("activeTab === 'about-developer'"));
  assert.ok(crLayoutSrc.includes('backLabel={`Back to ${repShortLabel} Portal`}'));

  // Master Admin Settings hosts DeveloperProfileManager cleanly separated from Primary Master Administrator card
  assert.ok(settingsSrc.includes('id="developer-profile-management"'));
  assert.ok(settingsSrc.includes('Primary Master Administrator'));
  assert.ok(adminLayoutSrc.includes('Developer Profile'));
  assert.ok(adminLayoutSrc.includes("setSettingsFocusSection('developer-profile')"));
});

test('Developer Profile (2): Student routeService resolves /about-developer cleanly without breaking existing routes', () => {
  assert.deepEqual(getRouteStateFromPath('/about-developer'), {
    activeTab: 'home',
    showProfile: false,
    showAboutDeveloper: true,
  });
  assert.deepEqual(getRouteStateFromPath('/notifications'), {
    activeTab: 'home',
    showProfile: false,
  });
  assert.equal(getPathFromRouteState('home', false, true), '/about-developer');
  assert.equal(getPathFromRouteState('home', true, false), '/profile');
  assert.equal(getPathFromRouteState('schedule', false, false), '/schedule');
});

test('Developer Profile (3): Missing Firestore document falls back gracefully to INITIAL_DEVELOPER_PROFILE', async () => {
  setSharedCacheUserScope('test-student-missing');
  invalidateDeveloperProfileCache();

  let getDocCalls = 0;
  const res = await fetchDeveloperProfile({
    mode: 'public',
    deps: {
      getDocFn: async () => {
        getDocCalls += 1;
        return { exists: () => false, data: () => undefined };
      },
    },
  });

  assert.equal(getDocCalls, 1);
  assert.equal(res.status, 'fallback_default');
  assert.equal(res.isFallback, true);
  assert.equal(res.existsInFirestore, false);
  assert.ok(res.profile);
  assert.equal(res.profile.fullName, 'HASNAIN QADIR');
  assert.equal(res.profile.professionalTitle, 'Developer & Creator of AWKUM ClassHub');
  assert.equal(res.profile.education, 'BS Software Engineering Student');
  assert.equal(res.profile.semester, '1st Semester');
  assert.equal(res.profile.academicBackground, 'Biology');
  assert.equal(res.profile.personalityTraits.length, 8);
  assert.equal(res.profile.interests.length, 6);
  assert.equal(
    res.profile.philosophy,
    'Think deeply. Design thoughtfully. Build something meaningful.'
  );
  assert.equal(res.profile.profileImage, null);
});

test('Developer Profile (4): Editing, saving text/links, cache invalidation, and scrubbing legacy dynamic profileImage round-trip accurately', async () => {
  setSharedCacheUserScope('test-admin-editor');
  invalidateDeveloperProfileCache();

  let storedDoc: Record<string, unknown> | null = null;
  let auditEntries = 0;

  const draft = cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
  draft.semester = '2nd Semester';
  draft.biography = 'Building practical academic tools for AWKUM students.';
  draft.philosophy = 'Clarity in architecture, warmth in craft.';
  draft.institution = 'Abdul Wali Khan University Mardan';
  draft.location = 'Mardan, Pakistan';
  draft.customQuote = 'Ship real reliability.';
  draft.personalityTraits = ['Detail-oriented', 'Calm under pressure', 'Architectural thinker'];
  draft.interests = ['Distributed Systems', 'UI/UX Design', 'Classical Music'];
  draft.achievements = ['Created AWKUM ClassHub PWA', 'Zero-downtime semester rollout'];
  draft.socialLinks = {
    github: 'https://github.com/hasnainqadir-dev',
    portfolio: 'https://example.com/portfolio',
    linkedin: 'https://www.linkedin.com/in/hasnainqadir',
    other: [{ label: 'Blog', url: 'https://example.com/blog' }],
  };
  // Even if stale dynamic profileImage is passed in, policy normalizes it to null
  draft.profileImage = {
    url: 'https://res.cloudinary.com/demo/image/upload/v123/awkum_classhub/developer_profile/portrait1.webp',
    publicId: 'awkum_classhub/developer_profile/portrait1',
  };

  const saved = await saveDeveloperProfile(draft, 'hasnainbuilds724656@gmail.com', {
    deps: {
      setDocFn: async (payload) => {
        storedDoc = payload as unknown as Record<string, unknown>;
      },
      recordAuditLogFn: async () => {
        auditEntries += 1;
      },
      getIdTokenFn: async () => 'admin-token',
    },
  });

  assert.equal(auditEntries, 1);
  const persistedDoc = storedDoc as Record<string, unknown> | null;
  assert.ok(persistedDoc);
  assert.equal(saved.profileImage, null);
  assert.equal(persistedDoc.profileImage, null);
  assert.equal(saved.semester, '2nd Semester');
  assert.deepEqual(saved.personalityTraits, [
    'Detail-oriented',
    'Calm under pressure',
    'Architectural thinker',
  ]);
  assert.deepEqual(saved.achievements, [
    'Created AWKUM ClassHub PWA',
    'Zero-downtime semester rollout',
  ]);

  // Verify subsequent read across portals sees saved text edits and ignores any legacy portrait field
  const fetched = await fetchDeveloperProfile({
    mode: 'public',
    forceRefresh: true,
    deps: {
      getDocFn: async () => ({
        exists: () => Boolean(storedDoc),
        data: () => ({
          ...(storedDoc || {}),
          profileImage: {
            url: 'https://res.cloudinary.com/demo/image/upload/v123/awkum_classhub/developer_profile/legacy.webp',
            publicId: 'awkum_classhub/developer_profile/legacy',
          },
        }),
      }),
    },
  });

  assert.equal(fetched.status, 'loaded');
  assert.ok(fetched.profile);
  assert.equal(fetched.profile.semester, '2nd Semester');
  assert.equal(fetched.profile.institution, 'Abdul Wali Khan University Mardan');
  assert.equal(fetched.profile.socialLinks?.other?.[0]?.label, 'Blog');
  assert.equal(fetched.profile.profileImage, null);
});

test('Developer Profile (5): Link validation rejects javascript:/data: URLs and strips legacy profileImage on parse', () => {
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHttpUrl('https://github.com/awkum'), true);

  const badDraft = cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
  badDraft.socialLinks = {
    github: 'javascript:alert(1)',
    other: [{ label: 'Bad', url: 'data:text/html,xss' }],
  };
  const validation = validateAndSanitizeDeveloperProfile(badDraft, 'admin@awkum.edu.pk');
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((e) => e.includes('GitHub')));
  assert.ok(validation.errors.some((e) => e.includes('Custom link')));
  assert.equal(validation.sanitized.profileImage, null);

  // Unsaved dirty comparison tracks text/links/published fields cleanly
  const base = cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
  const modified = cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
  assert.equal(hasDeveloperProfileChanges(modified, base), false);
  modified.semester = '2nd Semester';
  assert.equal(hasDeveloperProfileChanges(modified, base), true);

  // Parsing Firestore doc strips unsafe socialLinks & ignores any dynamic profileImage field
  const parsedUnsafe = parseDeveloperProfileDocument({
    fullName: 'HASNAIN QADIR',
    profileImage: { url: 'https://res.cloudinary.com/demo/image/upload/v1/old.webp', publicId: 'old' },
    socialLinks: {
      github: 'javascript:alert(1)',
      portfolio: 'https://valid.example.com',
      other: [{ label: 'Evil', url: 'javascript:void(0)' }],
    },
  });
  assert.equal(parsedUnsafe.profileImage, null);
  assert.equal(parsedUnsafe.socialLinks?.github, '');
  assert.equal(parsedUnsafe.socialLinks?.portfolio, 'https://valid.example.com');
  assert.deepEqual(parsedUnsafe.socialLinks?.other, []);
});

test('Developer Profile (6): Bundled static portrait asset exists with valid JPEG bytes, is precached, and Admin upload controls are completely removed', () => {
  assert.equal(STATIC_DEVELOPER_PORTRAIT_PATH, '/assets/developer-portrait.jpg');

  const portraitDiskPath = path.join(ROOT, 'public', 'assets', 'developer-portrait.jpg');
  assert.ok(fs.existsSync(portraitDiskPath), 'Bundled developer portrait file must exist');
  const bytes = fs.readFileSync(portraitDiskPath);
  assert.ok(bytes.length > 5000, 'Bundled developer portrait file must be non-empty');
  assert.equal(bytes[0], 0xff);
  assert.equal(bytes[1], 0xd8);
  assert.equal(bytes[2], 0xff);

  const swSrc = readSource('public/sw.js');
  assert.ok(swSrc.includes("'/assets/developer-portrait.jpg'"));

  const viewSrc = readSource('src/components/common/DeveloperProfileView.tsx');
  assert.ok(viewSrc.includes('STATIC_DEVELOPER_PORTRAIT_PATH'));
  assert.equal(viewSrc.includes('profileImage?.url'), false);

  const mgrSrc = readSource('src/components/admin/DeveloperProfileManager.tsx');
  assert.equal(mgrSrc.includes('<input'), true); // text inputs remain
  assert.equal(mgrSrc.includes('type="file"'), false);
  assert.equal(mgrSrc.includes('uploadDeveloperPortraitImage'), false);
  assert.equal(mgrSrc.includes('Replace Portrait'), false);
  assert.equal(mgrSrc.includes('Remove Photo'), false);
  assert.ok(mgrSrc.includes('STATIC_DEVELOPER_PORTRAIT_PATH'));

  // Personal user avatar uploader remains completely intact
  const settingsSrc = readSource('src/components/admin/SettingsSecurityView.tsx');
  assert.ok(settingsSrc.includes('ProfileImageModal'));
});

test('Developer Profile (7): Unpublished state blocks public viewers cleanly while Master Admin can edit draft', async () => {
  setSharedCacheUserScope('test-public-unpub');
  invalidateDeveloperProfileCache();

  const hiddenByFlag = await fetchDeveloperProfile({
    mode: 'public',
    deps: {
      getDocFn: async () => ({
        exists: () => true,
        data: () => ({
          ...INITIAL_DEVELOPER_PROFILE,
          published: false,
        }),
      }),
    },
  });
  assert.equal(hiddenByFlag.status, 'unpublished');
  assert.equal(hiddenByFlag.profile, null);

  // Simulate Firestore Rules returning permission-denied when published == false for non-admins
  const hiddenByRules = await fetchDeveloperProfile({
    mode: 'public',
    forceRefresh: true,
    deps: {
      getDocFn: async () => {
        const err = new Error('Missing or insufficient permissions.') as Error & { code?: string };
        err.code = 'permission-denied';
        throw err;
      },
    },
  });
  assert.equal(hiddenByRules.status, 'unpublished');
  assert.equal(hiddenByRules.profile, null);
  assert.equal(hiddenByRules.errorCode, 'permission-denied');

  // Admin editor mode can still load and edit unpublished draft
  setSharedCacheUserScope('test-admin-unpub');
  const adminView = await fetchDeveloperProfile({
    mode: 'admin',
    forceRefresh: true,
    deps: {
      getDocFn: async () => ({
        exists: () => true,
        data: () => ({
          ...INITIAL_DEVELOPER_PROFILE,
          published: false,
        }),
      }),
    },
  });
  assert.equal(adminView.status, 'loaded');
  assert.ok(adminView.profile);
  assert.equal(adminView.profile.published, false);
});

test('Developer Profile (8): Request coalescing runs 1 getDoc for 10 concurrent reads, and service/components use zero onSnapshot listeners or polling', async () => {
  setSharedCacheUserScope('test-coalescing');
  invalidateDeveloperProfileCache();

  let docReads = 0;
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      fetchDeveloperProfile({
        mode: 'public',
        deps: {
          getDocFn: async () => {
            docReads += 1;
            await new Promise((r) => setTimeout(r, 15));
            return {
              exists: () => true,
              data: () => ({ ...INITIAL_DEVELOPER_PROFILE, semester: '1st Semester', published: true }),
            };
          },
        },
      })
    )
  );

  assert.equal(docReads, 1, '10 concurrent calls must coalesce into 1 getDoc read');
  assert.ok(results.every((r) => r.status === 'loaded' && r.profile?.fullName === 'HASNAIN QADIR'));

  // Subsequent warm call reuses 5-minute TTL cache (0 extra reads)
  const warm = await fetchDeveloperProfile({
    mode: 'public',
    deps: {
      getDocFn: async () => {
        docReads += 1;
        return { exists: () => false, data: () => undefined };
      },
    },
  });
  assert.equal(docReads, 1);
  assert.equal(warm.status, 'loaded');

  // Static audit: zero onSnapshot or setInterval in Developer Profile modules
  const serviceSrc = readSource('src/lib/developerProfileService.ts');
  const viewSrc = readSource('src/components/common/DeveloperProfileView.tsx');
  const mgrSrc = readSource('src/components/admin/DeveloperProfileManager.tsx');
  assert.equal(serviceSrc.includes('onSnapshot'), false);
  assert.equal(viewSrc.includes('onSnapshot'), false);
  assert.equal(mgrSrc.includes('onSnapshot'), false);
  assert.equal(serviceSrc.includes('setInterval'), false);
  assert.equal(viewSrc.includes('setInterval'), false);
});

test('Developer Profile (9): Server removes developer_profile upload folder and portrait cleanup route while preserving personal user avatar uploads', async () => {
  const srv = await startTestServer({
    verifyCallerOverride: async (req) => {
      const authHeader = req.headers.authorization || '';
      if (authHeader === 'Bearer admin') {
        return { uid: 'adm-1', email: 'hasnainbuilds724656@gmail.com', idToken: 'admin' };
      }
      return null;
    },
    fetchUserOverride: async (uid) => {
      if (uid === 'adm-1') return { uid, role: 'master_admin', status: 'active' };
      return null;
    },
  });

  try {
    // 1. developer_profile folder is rejected even for active Master Admin
    const uploadRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({
        fileData: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        fileName: 'portrait.png',
        folder: 'awkum_classhub/developer_profile',
      }),
    });
    assert.equal(uploadRes.status, 403);
    const uploadJson: any = await uploadRes.json();
    assert.equal(uploadJson.code, 'FORBIDDEN_FOLDER');

    // 2. Orphan developer portrait cleanup endpoint is removed (404 / not registered)
    const cleanupRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile/cleanup-image`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({ publicId: 'awkum_classhub/developer_profile/pic1' }),
    });
    assert.equal(cleanupRes.status, 404);
  } finally {
    await srv.close();
  }
});

test('Developer Profile (10): Firestore security rules & system reset protection harden appConfig/developerProfile', () => {
  const rules = readSource('firestore.rules');

  assert.ok(rules.includes('function isActiveMasterAdmin()'));
  assert.ok(rules.includes('match /appConfig/{docId}'));
  assert.ok(rules.includes("docId == 'developerProfile'"));
  assert.ok(rules.includes("resource == null || resource.data.get('published', false) == true"));
  assert.ok(
    rules.includes('allow list: if isAuthoritativeMasterAdmin();') ||
      rules.includes('allow list: if isActiveMasterAdmin();')
  );
  assert.ok(
    rules.includes("(docId == 'developerProfile' && isActiveMasterAdmin())") ||
      rules.includes("allow delete: if docId == 'developerProfile' && isActiveMasterAdmin();")
  );
  assert.ok(rules.includes("request.resource.data.get('profileImage', null) == null"));

  // Protected from Danger Zone system reset
  assert.ok(PROTECTED_COLLECTIONS.has('appConfig'));
});

test('Developer Profile (11): POST /api/admin/developer-profile enforces Master Admin RBAC, validates text payloads, and clears profileImage server-side', async () => {
  const store = new Map<string, Map<string, Record<string, any>>>();
  const colMap = (col: string) => {
    let m = store.get(col);
    if (!m) {
      m = new Map();
      store.set(col, m);
    }
    return m;
  };

  colMap('admins').set('adm-1', { uid: 'adm-1', role: 'master_admin', status: 'active' });
  const srv = await startTestServer({
    verifyCallerOverride: async (req) => {
      const authHeader = req.headers.authorization || '';
      if (authHeader === 'Bearer student') return { uid: 'stu-1', email: 'stu@awkum.edu.pk', emailVerified: true, idToken: 'student' };
      if (authHeader === 'Bearer teacher') return { uid: 'tch-1', email: 'tch@awkum.edu.pk', emailVerified: true, idToken: 'teacher' };
      if (authHeader === 'Bearer cr') return { uid: 'cr-1', email: 'cr@awkum.edu.pk', emailVerified: true, idToken: 'cr' };
      if (authHeader === 'Bearer suspended-admin') {
        return { uid: 'adm-sus', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'suspended-admin' };
      }
      if (authHeader === 'Bearer unverified-admin') {
        return { uid: 'adm-unv', email: 'hasnainbuilds724656@gmail.com', emailVerified: false, idToken: 'unverified-admin' };
      }
      if (authHeader === 'Bearer admin') {
        return { uid: 'adm-1', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'admin' };
      }
      return null;
    },
    fetchUserOverride: async (uid) => {
      if (uid === 'stu-1') return { uid, role: 'student', status: 'active' };
      if (uid === 'tch-1') return { uid, role: 'teacher', teacherStatus: 'active', status: 'active' };
      if (uid === 'cr-1') return { uid, role: 'cr', isCR: true, crStatus: 'active', status: 'active' };
      if (uid === 'adm-sus') return { uid, role: 'master_admin', status: 'suspended' };
      if (uid === 'adm-unv') return { uid, role: 'master_admin', status: 'active' };
      if (uid === 'adm-1') return { uid, role: 'master_admin', status: 'active' };
      return null;
    },
    systemResetDbOverride: {
      getDoc: async (col, docId) => colMap(col).get(docId) ?? null,
      setDoc: async (col, docId, data) => {
        colMap(col).set(docId, structuredClone(data));
      },
      listDocs: async (col) =>
        Array.from(colMap(col).entries()).map(([id, data]) => ({ id, data: structuredClone(data) })),
      deleteDoc: async (col, docId) => {
        colMap(col).delete(docId);
      },
      addDoc: async (col, data) => {
        const id = `doc_${colMap(col).size + 1}`;
        colMap(col).set(id, structuredClone(data));
        return id;
      },
    },
  });

  try {
    const validDraft = cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
    validDraft.semester = '2nd Semester';

    // Unauthenticated -> 401
    const unauth = await fetch(`${srv.baseUrl}/api/admin/developer-profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: validDraft }),
    });
    assert.equal(unauth.status, 401);

    // Non-admin / suspended / unverified -> 403
    for (const token of ['student', 'teacher', 'cr', 'suspended-admin', 'unverified-admin']) {
      const res = await fetch(`${srv.baseUrl}/api/admin/developer-profile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ profile: validDraft }),
      });
      assert.equal(res.status, 403, `Expected 403 for ${token} saving developer profile`);
    }

    // Unsafe social URL rejected -> 400
    const badDraft = cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
    badDraft.socialLinks = { github: 'javascript:alert(1)' };
    const badRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({ profile: badDraft }),
    });
    assert.equal(badRes.status, 400);

    // Active verified Master Admin persists appConfig/developerProfile cleanly -> 200
    const okRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({ profile: validDraft }),
    });
    assert.equal(okRes.status, 200);
    const okJson: any = await okRes.json();
    assert.equal(okJson.success, true);
    assert.equal(okJson.profile.profileImage, null);
    assert.equal(okJson.profile.semester, '2nd Semester');
    const savedDoc = store.get('appConfig')?.get('developerProfile');
    assert.ok(savedDoc);
    assert.equal(savedDoc.profileImage, null);
    assert.equal(savedDoc.updatedBy, 'hasnainbuilds724656@gmail.com');
  } finally {
    await srv.close();
  }
});

test('Developer Profile (12): GET /api/admin/developer-profile/status enforces Master Admin RBAC, never auto-provisions missing admins/{uid}, and rejects revoked/conflicting records', async () => {
  const store = new Map<string, Map<string, Record<string, any>>>();
  const colMap = (col: string) => {
    let m = store.get(col);
    if (!m) {
      m = new Map();
      store.set(col, m);
    }
    return m;
  };

  const srv = await startTestServer({
    verifyCallerOverride: async (req) => {
      const authHeader = req.headers.authorization || '';
      if (authHeader === 'Bearer student') return { uid: 'stu-1', email: 'stu@awkum.edu.pk', emailVerified: true, idToken: 'student' };
      if (authHeader === 'Bearer admin') {
        return { uid: 'adm-1', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'admin' };
      }
      if (authHeader === 'Bearer unverified-admin') {
        return { uid: 'adm-unv', email: 'hasnainbuilds724656@gmail.com', emailVerified: false, idToken: 'unverified-admin' };
      }
      if (authHeader === 'Bearer conflict-admin') {
        return { uid: 'adm-conflict', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'conflict-admin' };
      }
      return null;
    },
    fetchUserOverride: async (uid) => {
      if (uid === 'stu-1') return { uid, role: 'student', status: 'active' };
      if (uid === 'adm-1') return { uid, role: 'master_admin', status: 'active' };
      if (uid === 'adm-unv') return { uid, role: 'master_admin', status: 'active' };
      if (uid === 'adm-conflict') return { uid, role: 'master_admin', status: 'active' };
      return null;
    },
    systemResetDbOverride: {
      getDoc: async (col, docId) => colMap(col).get(docId) ?? null,
      setDoc: async (col, docId, data) => {
        colMap(col).set(docId, structuredClone(data));
      },
      listDocs: async (col) =>
        Array.from(colMap(col).entries()).map(([id, data]) => ({ id, data: structuredClone(data) })),
      deleteDoc: async (col, docId) => {
        colMap(col).delete(docId);
      },
      addDoc: async () => 'log_1',
    },
  });

  try {
    const unauth = await fetch(`${srv.baseUrl}/api/admin/developer-profile/status`);
    assert.equal(unauth.status, 401);

    const forbidden = await fetch(`${srv.baseUrl}/api/admin/developer-profile/status`, {
      headers: { Authorization: 'Bearer student' },
    });
    assert.equal(forbidden.status, 403);

    // Readiness checks never create admin credentials.
    const missing = await fetch(`${srv.baseUrl}/api/admin/developer-profile/status`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(missing.status, 200);
    assert.equal((await missing.json()).canPersist, false);
    assert.equal(colMap('admins').has('adm-1'), false);

    // After explicit provisioning, the same caller can persist.
    colMap('admins').set('adm-1', { uid: 'adm-1', role: 'master_admin', status: 'active' });
    const provisionedRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile/status`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(provisionedRes.status, 200);
    const provisionedJson: any = await provisionedRes.json();
    assert.equal(provisionedJson.canPersist, true);
    assert.equal(provisionedJson.adminRecordPresent, true);
    assert.equal(provisionedJson.blockingCode, null);
    assert.equal(provisionedJson.uid, 'adm-1');
    const provisionedDoc = colMap('admins').get('adm-1');
    assert.ok(provisionedDoc);
    assert.equal(provisionedDoc.role, 'master_admin');
    assert.equal(provisionedDoc.status, 'active');

    // 2. Explicitly suspended/revoked admins/adm-1 is rejected with 403 and NOT overwritten
    colMap('admins').set('adm-1', {
      uid: 'adm-1',
      email: 'hasnainbuilds724656@gmail.com',
      role: 'master_admin',
      status: 'suspended',
      revoked: true,
    });
    const suspendedRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile/status`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(suspendedRes.status, 403);
    assert.equal(colMap('admins').get('adm-1')?.status, 'suspended');

    // 3. Unverified Master Admin email is rejected with 403 and NOT auto-provisioned
    const unverifiedRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile/status`, {
      headers: { Authorization: 'Bearer unverified-admin' },
    });
    assert.equal(unverifiedRes.status, 403);
    assert.equal(colMap('admins').get('adm-unv'), undefined);

    // 4. Conflicting users/{uid} role blocks auto-provisioning (status endpoint returns USER_PROFILE_ROLE_MISMATCH or RBAC 403)
    colMap('users').set('adm-conflict', { uid: 'adm-conflict', role: 'student', status: 'active' });
    const conflictRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile/status`, {
      headers: { Authorization: 'Bearer conflict-admin' },
    });
    assert.equal(conflictRes.status, 200);
    const conflictJson: any = await conflictRes.json();
    assert.equal(conflictJson.canPersist, false);
    assert.equal(conflictJson.userProfileRoleConflict, true);
    assert.equal(conflictJson.blockingCode, 'USER_PROFILE_ROLE_MISMATCH');
    assert.equal(colMap('admins').get('adm-conflict'), undefined);
  } finally {
    await srv.close();
  }
});

test('Developer Profile (13): Option B Team Showcase enforces zero fake data, allowlisted public projection, strict validation, and Meet Our Team UI contract', () => {
  assert.equal(DEVELOPER_TEAM_MEMBERS_COLLECTION, 'developerTeamMembers');
  assert.equal(TEAM_MEMBER_UPLOAD_FOLDER, 'awkum_classhub/team_members');
  assert.deepEqual(INITIAL_DEVELOPER_PROFILE.teamMembers, []);

  // Legacy Firestore doc without teamMembers resolves safely to [] with zero fabricated defaults
  const parsedLegacy = parseDeveloperProfileDocument({
    fullName: 'HASNAIN QADIR',
    professionalTitle: 'Developer',
  });
  assert.deepEqual(parsedLegacy.teamMembers, []);

  // Approved Cloudinary URL & public social URL strict checks
  assert.equal(
    isApprovedCloudinaryUrl('https://res.cloudinary.com/demo/image/upload/v1/awkum_classhub/team_members/a.webp'),
    true
  );
  assert.equal(isApprovedCloudinaryUrl('http://res.cloudinary.com/demo/image/upload/v1/a.webp'), false);
  assert.equal(isApprovedCloudinaryUrl('https://evil.example.com/a.webp'), false);
  assert.equal(isApprovedCloudinaryUrl('javascript:alert(1)'), false);
  assert.equal(isApprovedCloudinaryUrl('data:image/webp;base64,AAAA'), false);
  assert.equal(isApprovedCloudinaryUrl('/assets/team-afaq-ahmad.jpg'), false);

  assert.equal(isApprovedPublicSocialUrl('https://github.com/awkum-dev'), true);
  assert.equal(isApprovedPublicSocialUrl('http://github.com/awkum-dev'), false);
  assert.equal(isApprovedPublicSocialUrl('https://localhost/test'), false);
  assert.equal(isApprovedPublicSocialUrl('https://127.0.0.1/test'), false);
  assert.equal(isApprovedPublicSocialUrl('javascript:alert(1)'), false);

  // Input validator rejects missing name/role, bad displayOrder, bad photo URL, and bad social link
  const invalidRes = validateAndSanitizeTeamMemberInput({
    name: '   ',
    role: '',
    photoUrl: 'https://untrusted.example.com/pic.webp',
    socialUrl: 'http://insecure.example.com',
    displayOrder: -2,
    status: 'invalid_state',
  });
  assert.equal(invalidRes.valid, false);
  assert.ok(invalidRes.errors.length >= 5);

  // Public projection allowlist strips private/audit fields and excludes drafts & archived records
  const draftMember: DeveloperTeamMemberSource = {
    id: 'tm_draft',
    name: 'Draft Collaborator',
    role: 'UI Contributor',
    bio: 'Working on dark-mode refinements.',
    photoUrl: 'https://res.cloudinary.com/demo/image/upload/v1/awkum_classhub/team_members/draft.webp',
    altText: 'Draft Collaborator portrait',
    socialUrl: 'https://github.com/draft-dev',
    displayOrder: 0,
    status: 'draft',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    createdBy: 'admin@awkum.edu.pk',
    updatedBy: 'admin@awkum.edu.pk',
  };
  const archivedMember: DeveloperTeamMemberSource = {
    ...draftMember,
    id: 'tm_archived',
    name: 'Archived Member',
    status: 'archived',
    displayOrder: 1,
    archivedAt: '2026-12-02T00:00:00.000Z',
    archivedBy: 'admin@awkum.edu.pk',
  };
  const pubSecond: DeveloperTeamMemberSource = {
    ...draftMember,
    id: 'tm_pub_2',
    name: 'Published Second',
    role: 'QA Engineer',
    displayOrder: 2,
    status: 'published',
  };
  const pubFirst: DeveloperTeamMemberSource = {
    ...draftMember,
    id: 'tm_pub_1',
    name: 'Published First',
    role: 'Co-Architect',
    displayOrder: 1,
    status: 'published',
  };

  assert.equal(projectPublicTeamMember(draftMember), null);
  assert.equal(projectPublicTeamMember(archivedMember), null);

  const projection = buildSortedPublicTeamProjection([
    draftMember,
    pubSecond,
    archivedMember,
    pubFirst,
  ]);
  assert.equal(projection.length, 2);
  assert.deepEqual(
    projection.map((m) => m.id),
    ['tm_pub_1', 'tm_pub_2']
  );

  // Verify zero private/audit fields leak onto projected public objects
  for (const item of projection as Array<Record<string, any>>) {
    assert.equal('status' in item, false);
    assert.equal('createdAt' in item, false);
    assert.equal('updatedAt' in item, false);
    assert.equal('createdBy' in item, false);
    assert.equal('updatedBy' in item, false);
    assert.equal('archivedAt' in item, false);
    assert.equal('archivedBy' in item, false);
  }

  // Defensive parsePublicTeamProjection drops injected draft/archived entries & private metadata
  const sanitizedProjection = parsePublicTeamProjection([
    {
      id: 'tm_bad',
      name: 'Leaked Draft',
      role: 'Tester',
      status: 'draft',
      createdBy: 'secret@awkum.edu.pk',
    },
    {
      id: 'tm_ok',
      name: 'Public Member',
      role: 'Backend Lead',
      bio: 'Maintains API security.',
      photoUrl: 'https://res.cloudinary.com/demo/image/upload/v1/awkum_classhub/team_members/ok.webp',
      displayOrder: 0,
      email: 'private@awkum.edu.pk',
      phone: '+923001112233',
    },
  ]);
  assert.equal(sanitizedProjection.length, 1);
  assert.equal(sanitizedProjection[0].id, 'tm_ok');
  assert.equal('email' in (sanitizedProjection[0] as any), false);
  assert.equal('phone' in (sanitizedProjection[0] as any), false);

  // Student-facing view renders "Meet Our Team" + "The people behind AWKUM ClassHub" without fake seeds
  const viewSrc = readSource('src/components/common/DeveloperProfileView.tsx');
  assert.ok(viewSrc.includes('id="section-my-team"'));
  assert.ok(viewSrc.includes('Meet Our Team'));
  assert.ok(viewSrc.includes('The people behind AWKUM ClassHub'));
  assert.ok(viewSrc.includes('parsePublicTeamProjection'));
  assert.equal(viewSrc.includes('INITIAL_TEAM_MEMBERS'), false);
  assert.equal(viewSrc.includes('STATIC_AFAQ_PORTRAIT_PATH'), false);
  assert.equal(viewSrc.includes('AFAQ AHMAD'), false);
  assert.equal(viewSrc.includes('profileImage?.url'), false);

  // Master Admin workflow & image modal integration contracts
  const mgrSrc = readSource('src/components/admin/DeveloperProfileManager.tsx');
  assert.ok(mgrSrc.includes('id="my-team-management"'));
  assert.ok(mgrSrc.includes('Add Team Member'));
  assert.ok(mgrSrc.includes('TeamMemberImageModal'));
  assert.ok(mgrSrc.includes('Upload & Adjust Photo'));
  assert.ok(mgrSrc.includes('createAdminTeamMember'));
  assert.ok(mgrSrc.includes('updateAdminTeamMember'));
  assert.ok(mgrSrc.includes('reorderAdminTeamMembers'));
  assert.ok(mgrSrc.includes('archiveAdminTeamMember'));
  assert.ok(mgrSrc.includes('Save as Draft'));
  assert.ok(mgrSrc.includes('Save &amp; Publish'));
  assert.ok(mgrSrc.includes('Unpublish'));
  assert.ok(mgrSrc.includes('Card Preview'));
  assert.equal(mgrSrc.includes('AFAQ AHMAD'), false);
  assert.equal(mgrSrc.includes('Portrait Image URL'), false);
  assert.equal(mgrSrc.includes('type="file"'), false);

  const modalSrc = readSource('src/components/admin/TeamMemberImageModal.tsx');
  assert.ok(modalSrc.includes('renderOptimizedAvatarBlob'));
  assert.ok(modalSrc.includes('uploadTeamMemberWebpImage'));
  assert.ok(modalSrc.includes('computeDraggedCropOffsets'));
  assert.ok(modalSrc.includes('computeSquareCropRect'));

  const adminLayoutSrc = readSource('src/components/admin/AdminLayout.tsx');
  const settingsSrc = readSource('src/components/admin/SettingsSecurityView.tsx');
  assert.ok(adminLayoutSrc.includes("setSettingsFocusSection('team-members')"));
  assert.ok(adminLayoutSrc.includes('Add Team Member'));
  assert.ok(settingsSrc.includes('my-team-management'));
  assert.ok(PROTECTED_COLLECTIONS.has(DEVELOPER_TEAM_MEMBERS_COLLECTION));
});

test('Developer Profile (14): Team member WebP upload validates image/webp payload and POST /api/upload enforces Master Admin RBAC on awkum_classhub/team_members', async () => {
  // 1. Client service rejects non-WebP blobs before hitting the network
  const jpegBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' });
  await assert.rejects(
    () =>
      uploadTeamMemberWebpImage(jpegBlob, 'Afaq Ahmad', {
        getIdTokenFn: async () => 'admin-token',
      }),
    /WebP/
  );

  // 2. Client service posts WebP payload to /api/upload under awkum_classhub/team_members
  let capturedBody: Record<string, any> | null = null;
  const webpBlob = new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46])], { type: 'image/webp' });
  const clientRes = await uploadTeamMemberWebpImage(webpBlob, 'Zainab Ali', {
    getIdTokenFn: async () => 'admin-token',
    fetchFn: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          success: true,
          secureUrl: 'https://res.cloudinary.com/demo/image/upload/v1/awkum_classhub/team_members/zainab.webp',
          publicId: 'awkum_classhub/team_members/zainab',
          format: 'webp',
          bytes: 4096,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch,
  });

  assert.ok(capturedBody, 'fetchFn must capture upload payload');
  const parsedBody = capturedBody as Record<string, any>;
  assert.equal(parsedBody.folder, TEAM_MEMBER_UPLOAD_FOLDER);
  assert.ok(String(parsedBody.fileName || '').endsWith('.webp'));
  assert.ok(String(parsedBody.fileData || '').startsWith('data:image/webp;base64,'));
  assert.equal(clientRes.format, 'webp');
  assert.equal(
    clientRes.secureUrl,
    'https://res.cloudinary.com/demo/image/upload/v1/awkum_classhub/team_members/zainab.webp'
  );

  // 3. Server /api/upload restricts awkum_classhub/team_members strictly to verified active Master Admin
  const srv = await startTestServer({
    adminRecordReaderOverride: async uid => uid === 'adm-1' ? { uid, role: 'master_admin', status: 'active' } : null,
    verifyCallerOverride: async (req) => {
      const authHeader = req.headers.authorization || '';
      if (authHeader === 'Bearer student') return { uid: 'stu-1', email: 'stu@awkum.edu.pk', emailVerified: true, idToken: 'student' };
      if (authHeader === 'Bearer teacher') return { uid: 'tch-1', email: 'tch@awkum.edu.pk', emailVerified: true, idToken: 'teacher' };
      if (authHeader === 'Bearer cr') return { uid: 'cr-1', email: 'cr@awkum.edu.pk', emailVerified: true, idToken: 'cr' };
      if (authHeader === 'Bearer admin') return { uid: 'adm-1', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'admin' };
      return null;
    },
    fetchUserOverride: async (uid) => {
      if (uid === 'stu-1') return { uid, role: 'student', status: 'active' };
      if (uid === 'tch-1') return { uid, role: 'teacher', teacherStatus: 'active', status: 'active' };
      if (uid === 'cr-1') return { uid, role: 'cr', isCR: true, crStatus: 'active', status: 'active' };
      if (uid === 'adm-1') return { uid, role: 'master_admin', status: 'active' };
      return null;
    },
  });

  try {
    const samplePayload = JSON.stringify({
      fileData: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
      fileName: 'team_member.webp',
      folder: TEAM_MEMBER_UPLOAD_FOLDER,
    });

    const unauth = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: samplePayload,
    });
    assert.equal(unauth.status, 401);

    for (const token of ['student', 'teacher', 'cr']) {
      const forbidden = await fetch(`${srv.baseUrl}/api/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: samplePayload,
      });
      assert.equal(forbidden.status, 403, `Expected 403 for ${token} uploading to team_members`);
    }

    // Active verified Master Admin passes RBAC gate (returns 503 only when Cloudinary env vars are absent in test runner, never 401/403)
    const adminAttempt = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: samplePayload,
    });
    assert.notEqual(adminAttempt.status, 401);
    assert.notEqual(adminAttempt.status, 403);
  } finally {
    await srv.close();
  }
});

test('Developer Profile (15): Server /api/admin/developer-team* enforces Master Admin RBAC, draft privacy, publish/unpublish/reorder/archive lifecycle, rollback on projection failure, and Lead Developer projection preservation', async () => {
  const store = new Map<string, Map<string, Record<string, any>>>();
  const colMap = (col: string) => {
    let m = store.get(col);
    if (!m) {
      m = new Map();
      store.set(col, m);
    }
    return m;
  };
  let failNextProfileProjectionWrite = false;
  let clockMs = Date.parse('2026-12-12T10:00:00.000Z');

  colMap('admins').set('adm-1', { uid: 'adm-1', role: 'master_admin', status: 'active' });
  const srv = await startTestServer({
    developerTeamNowOverride: () => {
      clockMs += 1000;
      return clockMs;
    },
    verifyCallerOverride: async (req) => {
      const authHeader = req.headers.authorization || '';
      if (authHeader === 'Bearer student') return { uid: 'stu-1', email: 'stu@awkum.edu.pk', emailVerified: true, idToken: 'student' };
      if (authHeader === 'Bearer teacher') return { uid: 'tch-1', email: 'tch@awkum.edu.pk', emailVerified: true, idToken: 'teacher' };
      if (authHeader === 'Bearer cr') return { uid: 'cr-1', email: 'cr@awkum.edu.pk', emailVerified: true, idToken: 'cr' };
      if (authHeader === 'Bearer suspended-admin') {
        return { uid: 'adm-sus', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'suspended-admin' };
      }
      if (authHeader === 'Bearer unverified-admin') {
        return { uid: 'adm-unv', email: 'hasnainbuilds724656@gmail.com', emailVerified: false, idToken: 'unverified-admin' };
      }
      if (authHeader === 'Bearer admin') {
        return { uid: 'adm-1', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'admin' };
      }
      return null;
    },
    fetchUserOverride: async (uid) => {
      if (uid === 'stu-1') return { uid, role: 'student', status: 'active' };
      if (uid === 'tch-1') return { uid, role: 'teacher', teacherStatus: 'active', status: 'active' };
      if (uid === 'cr-1') return { uid, role: 'cr', isCR: true, crStatus: 'active', status: 'active' };
      if (uid === 'adm-sus') return { uid, role: 'master_admin', status: 'suspended' };
      if (uid === 'adm-unv') return { uid, role: 'master_admin', status: 'active' };
      if (uid === 'adm-1') return { uid, role: 'master_admin', status: 'active' };
      return null;
    },
    systemResetDbOverride: {
      getDoc: async (col, docId) => colMap(col).get(docId) ?? null,
      setDoc: async (col, docId, data) => {
        if (
          failNextProfileProjectionWrite &&
          col === 'appConfig' &&
          docId === 'developerProfile'
        ) {
          failNextProfileProjectionWrite = false;
          throw new Error('Simulated projection commit failure');
        }
        colMap(col).set(docId, structuredClone(data));
      },
      listDocs: async (col) =>
        Array.from(colMap(col).entries()).map(([id, data]) => ({
          id,
          data: structuredClone(data),
        })),
      deleteDoc: async (col, docId) => {
        colMap(col).delete(docId);
      },
      addDoc: async (col, data) => {
        const id = `doc_${colMap(col).size + 1}`;
        colMap(col).set(id, structuredClone(data));
        return id;
      },
    },
  });

  try {
    // 1. Unauthenticated caller -> 401 across endpoints
    const unauthList = await fetch(`${srv.baseUrl}/api/admin/developer-team`);
    assert.equal(unauthList.status, 401);

    // 2. Student / Teacher / CR / Suspended Admin / Unverified Admin -> 403
    for (const token of ['student', 'teacher', 'cr', 'suspended-admin', 'unverified-admin']) {
      const listRes = await fetch(`${srv.baseUrl}/api/admin/developer-team`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(listRes.status, 403, `Expected 403 listing team for ${token}`);

      const createRes = await fetch(`${srv.baseUrl}/api/admin/developer-team`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: 'Unauthorized Add',
          role: 'Contributor',
          status: 'published',
        }),
      });
      assert.equal(createRes.status, 403, `Expected 403 creating team member for ${token}`);
    }

    // 3. Create Member 1 as DRAFT -> stored in developerTeamMembers, EXCLUDED from appConfig/developerProfile.teamMembers
    const draftCreateRes = await fetch(`${srv.baseUrl}/api/admin/developer-team`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({
        name: 'Member Draft',
        role: 'UI Systems Partner',
        bio: 'Designing accessible student screens.',
        photoUrl: 'https://res.cloudinary.com/demo/image/upload/v1/awkum_classhub/team_members/m1.webp',
        altText: 'Member Draft headshot',
        socialUrl: 'https://github.com/member-draft',
        status: 'draft',
      }),
    });
    assert.equal(draftCreateRes.status, 201);
    const draftJson: any = await draftCreateRes.json();
    const m1Id = draftJson.member.id;
    assert.equal(draftJson.member.status, 'draft');
    assert.deepEqual(draftJson.publicProjection, []);
    assert.deepEqual(store.get('appConfig')?.get('developerProfile')?.teamMembers, []);
    assert.ok(store.get('developerTeamMembers')?.get(m1Id));

    // 4. Reject invalid/non-Cloudinary photoUrl or missing role on create -> 400
    const badCreateRes = await fetch(`${srv.baseUrl}/api/admin/developer-team`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({
        name: 'Invalid Photo',
        role: 'Tester',
        photoUrl: 'https://evil.example.com/pic.png',
        status: 'published',
      }),
    });
    assert.equal(badCreateRes.status, 400);

    // 5. Publish Member 1 -> immediately appears in allowlisted public projection WITHOUT private fields
    const publishRes = await fetch(`${srv.baseUrl}/api/admin/developer-team/${m1Id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({
        name: 'Member Alpha',
        status: 'published',
      }),
    });
    assert.equal(publishRes.status, 200);
    const pubJson: any = await publishRes.json();
    assert.equal(pubJson.publicProjection.length, 1);
    assert.equal(pubJson.publicProjection[0].name, 'Member Alpha');
    assert.equal('status' in pubJson.publicProjection[0], false);
    assert.equal('createdBy' in pubJson.publicProjection[0], false);
    assert.equal(store.get('appConfig')?.get('developerProfile')?.teamMembers?.length, 1);

    // 6. Create Member 2 directly as PUBLISHED -> both appear ordered by displayOrder
    const secondCreateRes = await fetch(`${srv.baseUrl}/api/admin/developer-team`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({
        name: 'Member Beta',
        role: 'QA Specialist',
        bio: 'Tests timetables and attendance flows.',
        photoUrl: 'https://res.cloudinary.com/demo/image/upload/v1/awkum_classhub/team_members/m2.webp',
        status: 'published',
        displayOrder: 1,
      }),
    });
    assert.equal(secondCreateRes.status, 201);
    const secondJson: any = await secondCreateRes.json();
    const m2Id = secondJson.member.id;
    assert.deepEqual(
      secondJson.publicProjection.map((m: any) => m.id),
      [m1Id, m2Id]
    );

    // 7. Reorder Members -> swaps order in both developerTeamMembers and public projection
    const reorderRes = await fetch(`${srv.baseUrl}/api/admin/developer-team/reorder`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({
        orderedIds: [m2Id, m1Id],
      }),
    });
    assert.equal(reorderRes.status, 200);
    const reorderJson: any = await reorderRes.json();
    assert.deepEqual(
      reorderJson.publicProjection.map((m: any) => m.id),
      [m2Id, m1Id]
    );

    // 8. Saving Lead Developer Profile via /api/admin/developer-profile preserves authoritative team projection & blocks injected draft items
    const leadDraft = cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
    leadDraft.semester = '3rd Semester';
    leadDraft.teamMembers = [
      {
        id: 'spoofed',
        name: 'Spoofed Injected Member',
        role: 'Fake',
        bio: '',
        photoUrl: '',
        altText: '',
        displayOrder: 0,
      },
    ];
    const saveLeadRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({ profile: leadDraft }),
    });
    assert.equal(saveLeadRes.status, 200);
    const saveLeadJson: any = await saveLeadRes.json();
    assert.deepEqual(
      saveLeadJson.profile.teamMembers.map((m: any) => m.id),
      [m2Id, m1Id]
    );

    // 9. Hide/Unpublish Member 2 -> stays in developerTeamMembers as 'draft', immediately removed from public projection
    const unpubRes = await fetch(`${srv.baseUrl}/api/admin/developer-team/${m2Id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({ status: 'draft' }),
    });
    assert.equal(unpubRes.status, 200);
    const unpubJson: any = await unpubRes.json();
    assert.deepEqual(
      unpubJson.publicProjection.map((m: any) => m.id),
      [m1Id]
    );
    assert.equal(store.get('developerTeamMembers')?.get(m2Id)?.status, 'draft');

    // 10. Archive Member 1 -> soft-archived with audit fields, removed from public projection
    const archiveRes = await fetch(`${srv.baseUrl}/api/admin/developer-team/${m1Id}/archive`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(archiveRes.status, 200);
    const archiveJson: any = await archiveRes.json();
    assert.equal(archiveJson.member.status, 'archived');
    assert.ok(archiveJson.member.archivedAt);
    assert.equal(archiveJson.member.archivedBy, 'hasnainbuilds724656@gmail.com');
    assert.deepEqual(archiveJson.publicProjection, []);

    // 11. Partial write failure (projection update throws) fails loudly with 500 AND rolls back source record
    failNextProfileProjectionWrite = true;
    const failedCreateRes = await fetch(`${srv.baseUrl}/api/admin/developer-team`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({
        id: 'tm_rollback_test',
        name: 'Rollback Candidate',
        role: 'Tester',
        status: 'published',
      }),
    });
    assert.equal(failedCreateRes.status, 500);
    assert.equal(
      store.get('developerTeamMembers')?.get('tm_rollback_test'),
      undefined,
      'Source document must roll back when public projection write fails'
    );

    // 12. Admin list returns all historical source members (draft + archived)
    const finalListRes = await fetch(`${srv.baseUrl}/api/admin/developer-team`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(finalListRes.status, 200);
    const finalListJson: any = await finalListRes.json();
    assert.equal(finalListJson.members.length, 2);

    // 13. Client service functions reject loudly on backend error (never fake success)
    await assert.rejects(
      () =>
        createAdminTeamMember(
          { name: 'X', role: 'Y', bio: '', photoUrl: '', altText: '', socialUrl: '', displayOrder: 0, status: 'draft' },
          {
            getIdTokenFn: async () => 'admin-token',
            fetchFn: (async () =>
              new Response(JSON.stringify({ error: 'Server rejected mutation' }), {
                status: 500,
                headers: { 'Content-Type': 'application/json' },
              })) as typeof fetch,
          }
        ),
      /Server rejected mutation/
    );
    await assert.rejects(
      () =>
        fetchAdminTeamMembers({
          getIdTokenFn: async () => 'admin-token',
          fetchFn: (async () =>
            new Response(JSON.stringify({ error: 'Forbidden' }), {
              status: 403,
              headers: { 'Content-Type': 'application/json' },
            })) as typeof fetch,
        }),
      /Forbidden/
    );
    await assert.rejects(
      () =>
        updateAdminTeamMember(
          'tm_1',
          { status: 'published' },
          {
            getIdTokenFn: async () => 'admin-token',
            fetchFn: (async () =>
              new Response(JSON.stringify({ error: 'Not found' }), {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
              })) as typeof fetch,
          }
        ),
      /Not found/
    );
    await assert.rejects(
      () =>
        reorderAdminTeamMembers(['tm_1'], {
          getIdTokenFn: async () => 'admin-token',
          fetchFn: (async () =>
            new Response(JSON.stringify({ error: 'Reorder failed' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            })) as typeof fetch,
        }),
      /Reorder failed/
    );
    await assert.rejects(
      () =>
        archiveAdminTeamMember('tm_1', {
          getIdTokenFn: async () => 'admin-token',
          fetchFn: (async () =>
            new Response(JSON.stringify({ error: 'Archive failed' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            })) as typeof fetch,
        }),
      /Archive failed/
    );
  } finally {
    await srv.close();
  }
});

test('Developer Profile (16): Published Cloud Run PERMISSION_DENIED falls back cleanly to caller REST for profile & team mutations, and Admin portal isolates Developer & Team in sidebar + separate tabs', async () => {
  // 1. UI separation assertions: AdminLayout dedicated sidebar section + lazy load + Manager separated tabs
  const adminLayoutSrc = readSource('src/components/admin/AdminLayout.tsx');
  const mgrSrc = readSource('src/components/admin/DeveloperProfileManager.tsx');
  assert.ok(adminLayoutSrc.includes("'developer-team'"));
  assert.ok(adminLayoutSrc.includes("label: 'Developer & Team'"));
  assert.ok(adminLayoutSrc.includes("import('./DeveloperProfileManager')"));
  assert.equal(/import\s*\{[^}]*DeveloperProfileManager[^}]*\}\s*from/.test(adminLayoutSrc), false);
  assert.ok(mgrSrc.includes("initialTab = 'lead_developer'"));
  assert.ok(mgrSrc.includes('Lead Developer Profile'));
  assert.ok(mgrSrc.includes('Team Members'));

  // 2. Published Cloud Run simulation: Admin SDK is initialized but throws PERMISSION_DENIED (code 7) on awku-mardan
  const restStore = new Map<string, Map<string, Record<string, any>>>();
  const colMap = (col: string) => {
    let m = restStore.get(col);
    if (!m) {
      m = new Map();
      restStore.set(col, m);
    }
    return m;
  };
  const encodeVal = (v: any): any => {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === 'string') return { stringValue: v };
    if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeVal) } };
    if (typeof v === 'object') {
      const fields: Record<string, any> = {};
      for (const [k, val] of Object.entries(v)) {
        if (val !== undefined) fields[k] = encodeVal(val);
      }
      return { mapValue: { fields } };
    }
    return { stringValue: String(v) };
  };
  const decodeVal = (raw: any): any => {
    if (!raw || typeof raw !== 'object') return null;
    if ('nullValue' in raw) return null;
    if ('booleanValue' in raw) return Boolean(raw.booleanValue);
    if ('integerValue' in raw) return Number(raw.integerValue);
    if ('doubleValue' in raw) return Number(raw.doubleValue);
    if ('stringValue' in raw) return String(raw.stringValue);
    if ('arrayValue' in raw) return Array.isArray(raw.arrayValue?.values) ? raw.arrayValue.values.map(decodeVal) : [];
    if ('mapValue' in raw) {
      const out: Record<string, any> = {};
      for (const [k, val] of Object.entries(raw.mapValue?.fields || {})) out[k] = decodeVal(val);
      return out;
    }
    return null;
  };
  const decodeFields = (fields: Record<string, any>) => {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields || {})) out[k] = decodeVal(v);
    return out;
  };

  const permErr = () => Object.assign(new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.'), { code: 7 });
  const failingAdminDb: any = {
    collection: (col: string) => ({
      doc: (_id: string) => ({
        get: async () => { throw permErr(); },
        set: async () => { throw permErr(); },
        delete: async () => { throw permErr(); },
      }),
      orderBy: () => ({ limit: () => ({ get: async () => { throw permErr(); } }) }),
      where: () => ({ limit: () => ({ get: async () => { throw permErr(); } }) }),
      limit: () => ({ get: async () => { throw permErr(); } }),
      add: async () => { throw permErr(); },
    }),
    runTransaction: async () => { throw permErr(); },
  };

  let restCalls = 0;
  const mockRestFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    restCalls += 1;
    const urlStr = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    assert.equal(init?.headers && (init.headers as Record<string, string>).Authorization, 'Bearer admin');

    if (urlStr.endsWith(':commit') && method === 'POST') {
      const parsed = JSON.parse(String(init?.body || '{}'));
      for (const w of parsed.writes || []) {
        const docName: string = w?.update?.name || '';
        const idx = docName.indexOf('/documents/');
        const rel = idx >= 0 ? docName.slice(idx + '/documents/'.length) : '';
        const parts = rel.split('/');
        const docId = decodeURIComponent(parts.pop() || '');
        const col = parts.join('/');
        const decoded = decodeFields(w?.update?.fields || {});
        if (w.updateMask) {
          const prev = colMap(col).get(docId) || {};
          colMap(col).set(docId, { ...prev, ...decoded });
        } else {
          colMap(col).set(docId, decoded);
        }
      }
      return new Response(JSON.stringify({ writeResults: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    const docMarker = '/documents/';
    const docIdx = urlStr.indexOf(docMarker);
    const relPath = docIdx >= 0 ? urlStr.slice(docIdx + docMarker.length).split('?')[0] : '';
    const segments = relPath.split('/').filter(Boolean).map(decodeURIComponent);

    if (method === 'GET' && segments.length === 1) {
      const col = segments[0];
      const documents = Array.from(colMap(col).entries()).map(([id, data]) => ({
        name: `projects/awku-mardan/databases/(default)/documents/${col}/${id}`,
        fields: encodeVal(data).mapValue.fields,
      }));
      return new Response(JSON.stringify({ documents }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (segments.length >= 2) {
      const docId = segments.pop()!;
      const col = segments.join('/');
      if (method === 'GET') {
        const found = colMap(col).get(docId);
        if (!found) return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
        return new Response(
          JSON.stringify({
            name: `projects/awku-mardan/databases/(default)/documents/${col}/${docId}`,
            fields: encodeVal(found).mapValue.fields,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (method === 'PATCH') {
        const parsed = JSON.parse(String(init?.body || '{}'));
        const decoded = decodeFields(parsed.fields || {});
        colMap(col).set(docId, decoded);
        return new Response(
          JSON.stringify({
            name: `projects/awku-mardan/databases/(default)/documents/${col}/${docId}`,
            fields: encodeVal(decoded).mapValue.fields,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    return new Response(JSON.stringify({ error: 'Unhandled mock REST route' }), { status: 404 });
  }) as typeof fetch;

  colMap('admins').set('adm-pub', { uid: 'adm-pub', role: 'master_admin', status: 'active' });
  const srv = await startTestServer({
    adminDbOverride: failingAdminDb,
    isProductionOverride: true,
    restFetchOverride: mockRestFetch,
    verifyCallerOverride: async (req) =>
      req.headers.authorization === 'Bearer admin'
        ? { uid: 'adm-pub', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'admin' }
        : null,
    fetchUserOverride: async (uid) =>
      uid === 'adm-pub' ? { uid, role: 'master_admin', status: 'active' } : null,
  });

  try {
    // Status check succeeds via caller REST fallback with an existing admins/adm-pub record
    const statusRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile/status`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson: any = await statusRes.json();
    assert.equal(statusJson.canPersist, true);
    assert.equal(statusJson.firestoreMode, 'rest_fallback');
    assert.ok(colMap('admins').get('adm-pub'));

    // Creating & publishing a team member succeeds via caller REST transaction fallback (:commit)
    const addTeamRes = await fetch(`${srv.baseUrl}/api/admin/developer-team`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({
        name: 'Published Team Member',
        role: 'Backend Architect',
        bio: 'Maintains production resilience.',
        photoUrl: 'https://res.cloudinary.com/demo/image/upload/v1/awkum_classhub/team_members/pub.webp',
        status: 'published',
      }),
    });
    assert.equal(addTeamRes.status, 201);
    const addTeamJson: any = await addTeamRes.json();
    assert.equal(addTeamJson.member.name, 'Published Team Member');
    assert.equal(addTeamJson.publicProjection.length, 1);

    // Updating Lead Developer Profile succeeds via caller REST fallback and preserves projection
    const leadDraft = cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
    leadDraft.semester = '4th Semester';
    const saveLeadRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({ profile: leadDraft }),
    });
    assert.equal(saveLeadRes.status, 200);
    const saveLeadJson: any = await saveLeadRes.json();
    assert.equal(saveLeadJson.profile.semester, '4th Semester');
    assert.equal(saveLeadJson.profile.teamMembers.length, 1);
    assert.ok(restCalls > 0);
  } finally {
    await srv.close();
  }
});

test('Developer Profile (16): Published Cloud Run PERMISSION_DENIED falls back cleanly to caller REST for profile & team mutations, and Admin portal isolates Developer & Team in sidebar + separate tabs', async () => {
  // 1. UI separation assertions: AdminLayout dedicated sidebar section + lazy load + Manager separated tabs
  const adminLayoutSrc = readSource('src/components/admin/AdminLayout.tsx');
  const mgrSrc = readSource('src/components/admin/DeveloperProfileManager.tsx');
  assert.ok(adminLayoutSrc.includes("'developer-team'"));
  assert.ok(adminLayoutSrc.includes("label: 'Developer & Team'"));
  assert.ok(adminLayoutSrc.includes("import('./DeveloperProfileManager')"));
  assert.equal(/import\s*\{[^}]*DeveloperProfileManager[^}]*\}\s*from/.test(adminLayoutSrc), false);
  assert.ok(mgrSrc.includes("initialTab = 'lead_developer'"));
  assert.ok(mgrSrc.includes('Lead Developer Profile'));
  assert.ok(mgrSrc.includes('Team Members'));

  // 2. Published Cloud Run simulation: Admin SDK is initialized but throws PERMISSION_DENIED (code 7) on awku-mardan
  const restStore = new Map<string, Map<string, Record<string, any>>>();
  const colMap = (col: string) => {
    let m = restStore.get(col);
    if (!m) {
      m = new Map();
      restStore.set(col, m);
    }
    return m;
  };
  const encodeVal = (v: any): any => {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === 'string') return { stringValue: v };
    if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeVal) } };
    if (typeof v === 'object') {
      const fields: Record<string, any> = {};
      for (const [k, val] of Object.entries(v)) {
        if (val !== undefined) fields[k] = encodeVal(val);
      }
      return { mapValue: { fields } };
    }
    return { stringValue: String(v) };
  };
  const decodeVal = (raw: any): any => {
    if (!raw || typeof raw !== 'object') return null;
    if ('nullValue' in raw) return null;
    if ('booleanValue' in raw) return Boolean(raw.booleanValue);
    if ('integerValue' in raw) return Number(raw.integerValue);
    if ('doubleValue' in raw) return Number(raw.doubleValue);
    if ('stringValue' in raw) return String(raw.stringValue);
    if ('arrayValue' in raw) return Array.isArray(raw.arrayValue?.values) ? raw.arrayValue.values.map(decodeVal) : [];
    if ('mapValue' in raw) {
      const out: Record<string, any> = {};
      for (const [k, val] of Object.entries(raw.mapValue?.fields || {})) out[k] = decodeVal(val);
      return out;
    }
    return null;
  };
  const decodeFields = (fields: Record<string, any>) => {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields || {})) out[k] = decodeVal(v);
    return out;
  };

  const permErr = () => Object.assign(new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.'), { code: 7 });
  const failingAdminDb: any = {
    collection: (col: string) => ({
      doc: (_id: string) => ({
        get: async () => { throw permErr(); },
        set: async () => { throw permErr(); },
        delete: async () => { throw permErr(); },
      }),
      orderBy: () => ({ limit: () => ({ get: async () => { throw permErr(); } }) }),
      where: () => ({ limit: () => ({ get: async () => { throw permErr(); } }) }),
      limit: () => ({ get: async () => { throw permErr(); } }),
      add: async () => { throw permErr(); },
    }),
    runTransaction: async () => { throw permErr(); },
  };

  let restCalls = 0;
  const mockRestFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    restCalls += 1;
    const urlStr = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    assert.equal(init?.headers && (init.headers as Record<string, string>).Authorization, 'Bearer admin');

    if (urlStr.endsWith(':commit') && method === 'POST') {
      const parsed = JSON.parse(String(init?.body || '{}'));
      for (const w of parsed.writes || []) {
        const docName: string = w?.update?.name || '';
        const idx = docName.indexOf('/documents/');
        const rel = idx >= 0 ? docName.slice(idx + '/documents/'.length) : '';
        const parts = rel.split('/');
        const docId = decodeURIComponent(parts.pop() || '');
        const col = parts.join('/');
        const decoded = decodeFields(w?.update?.fields || {});
        if (w.updateMask) {
          const prev = colMap(col).get(docId) || {};
          colMap(col).set(docId, { ...prev, ...decoded });
        } else {
          colMap(col).set(docId, decoded);
        }
      }
      return new Response(JSON.stringify({ writeResults: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    const docMarker = '/documents/';
    const docIdx = urlStr.indexOf(docMarker);
    const relPath = docIdx >= 0 ? urlStr.slice(docIdx + docMarker.length).split('?')[0] : '';
    const segments = relPath.split('/').filter(Boolean).map(decodeURIComponent);

    if (method === 'GET' && segments.length === 1) {
      const col = segments[0];
      const documents = Array.from(colMap(col).entries()).map(([id, data]) => ({
        name: `projects/awku-mardan/databases/(default)/documents/${col}/${id}`,
        fields: encodeVal(data).mapValue.fields,
      }));
      return new Response(JSON.stringify({ documents }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (segments.length >= 2) {
      const docId = segments.pop()!;
      const col = segments.join('/');
      if (method === 'GET') {
        const found = colMap(col).get(docId);
        if (!found) return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
        return new Response(
          JSON.stringify({
            name: `projects/awku-mardan/databases/(default)/documents/${col}/${docId}`,
            fields: encodeVal(found).mapValue.fields,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (method === 'PATCH') {
        const parsed = JSON.parse(String(init?.body || '{}'));
        const decoded = decodeFields(parsed.fields || {});
        colMap(col).set(docId, decoded);
        return new Response(
          JSON.stringify({
            name: `projects/awku-mardan/databases/(default)/documents/${col}/${docId}`,
            fields: encodeVal(decoded).mapValue.fields,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    return new Response(JSON.stringify({ error: 'Unhandled mock REST route' }), { status: 404 });
  }) as typeof fetch;

  colMap('admins').set('adm-pub', { uid: 'adm-pub', role: 'master_admin', status: 'active' });
  const srv = await startTestServer({
    adminDbOverride: failingAdminDb,
    isProductionOverride: true,
    restFetchOverride: mockRestFetch,
    verifyCallerOverride: async (req) =>
      req.headers.authorization === 'Bearer admin'
        ? { uid: 'adm-pub', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 'admin' }
        : null,
    fetchUserOverride: async (uid) =>
      uid === 'adm-pub' ? { uid, role: 'master_admin', status: 'active' } : null,
  });

  try {
    // Status check succeeds via caller REST fallback with an existing admins/adm-pub record
    const statusRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile/status`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson: any = await statusRes.json();
    assert.equal(statusJson.canPersist, true);
    assert.equal(statusJson.firestoreMode, 'rest_fallback');
    assert.ok(colMap('admins').get('adm-pub'));

    // Creating & publishing a team member succeeds via caller REST transaction fallback (:commit)
    const addTeamRes = await fetch(`${srv.baseUrl}/api/admin/developer-team`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({
        name: 'Published Team Member',
        role: 'Backend Architect',
        bio: 'Maintains production resilience.',
        photoUrl: 'https://res.cloudinary.com/demo/image/upload/v1/awkum_classhub/team_members/pub.webp',
        status: 'published',
      }),
    });
    assert.equal(addTeamRes.status, 201);
    const addTeamJson: any = await addTeamRes.json();
    assert.equal(addTeamJson.member.name, 'Published Team Member');
    assert.equal(addTeamJson.publicProjection.length, 1);

    // Updating Lead Developer Profile succeeds via caller REST fallback and preserves projection
    const leadDraft = cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
    leadDraft.semester = '4th Semester';
    const saveLeadRes = await fetch(`${srv.baseUrl}/api/admin/developer-profile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin',
      },
      body: JSON.stringify({ profile: leadDraft }),
    });
    assert.equal(saveLeadRes.status, 200);
    const saveLeadJson: any = await saveLeadRes.json();
    assert.equal(saveLeadJson.profile.semester, '4th Semester');
    assert.equal(saveLeadJson.profile.teamMembers.length, 1);
    assert.ok(restCalls > 0);
  } finally {
    await srv.close();
  }
});

