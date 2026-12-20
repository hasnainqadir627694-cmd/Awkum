import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('LoginScreen skips invitation verification HTTP call for email accounts and scopes cache immediately after Auth sign-in', () => {
  const loginSrc = readSource('src/components/screens/LoginScreen.tsx');

  // Must gate verifyTeacherInvitation strictly to non-email identifiers
  assert.ok(
    loginSrc.includes("const isEmailIdentifier = cleanIdentifier.includes('@');"),
    'LoginScreen must detect email identifiers before invitation lookup'
  );
  assert.ok(
    loginSrc.includes("if (!isEmailIdentifier && (cleanIdentifier.includes('-') || cleanIdentifier.length >= 6))"),
    'LoginScreen must skip verifyTeacherInvitation when identifier contains @'
  );

  // Must scope shared Firestore cache immediately after Firebase Auth sign-in succeeds
  const signInIdx = loginSrc.indexOf('const cred = await signInWithEmailAndPassword(auth, cleanIdentifier, password);');
  const scopeIdx = loginSrc.indexOf('setSharedCacheUserScope(cred.user.uid);');
  const resolveIdx = loginSrc.indexOf('const resolution = await resolveUserRole(cleanIdentifier, password, verifiedUid);');
  assert.ok(signInIdx !== -1 && scopeIdx > signInIdx && resolveIdx > scopeIdx,
    'setSharedCacheUserScope(cred.user.uid) must execute immediately after signInWithEmailAndPassword and before resolveUserRole'
  );

  // Must pre-warm portal bundle early
  assert.ok(loginSrc.includes("onPreloadRole?.('master_admin', 'student')"));
  assert.ok(loginSrc.includes("onPreloadRole?.(resolution.role, 'student')"));
});

test('authService deduplicates concurrent resolveUserRole calls and parallelizes role validators', () => {
  const authSrc = readSource('src/lib/authService.ts');

  // In-flight + short-TTL deduplication cleared on cache invalidation
  assert.ok(authSrc.includes('INFLIGHT_ROLE_RESOLUTION'));
  assert.ok(authSrc.includes('RECENT_ROLE_RESOLUTION'));
  const invStart = authSrc.indexOf('export function invalidateAuthValidationCaches(): void {');
  const invEnd = authSrc.indexOf('}', invStart);
  const invBody = authSrc.slice(invStart, invEnd);
  assert.ok(invBody.includes('INFLIGHT_ROLE_RESOLUTION.clear()'));
  assert.ok(invBody.includes('RECENT_ROLE_RESOLUTION.clear()'));

  // Master Admin cold lookup must remain bounded and preserve suspension gate
  const resolveStart = authSrc.indexOf('export async function resolveUserRole(');
  const resolveEnd = authSrc.indexOf('export async function searchUsersInFirestoreOrServer(');
  const resolveBody = authSrc.slice(resolveStart, resolveEnd);
  assert.ok(resolveBody.includes("getCachedUserDocData('master_admin')"));
  assert.ok(resolveBody.includes("data.status === 'suspended'"));
  assert.ok(resolveBody.includes('450'));

  // Step 2 loads canonical user profile and runs conditional CR/GR/Teacher validators in parallel
  assert.ok(resolveBody.includes('shouldVerifyRepAssignmentOnBoot('));
  assert.ok(resolveBody.includes('shouldRunTeacherRoleQueriesForUserDoc('));
  assert.ok(resolveBody.includes('const [crVerdict, grVerdict, baseTeacherVerdict] = await Promise.all(['));
});

test('App.tsx scopes cache before resolveUserRole, preloads immediately, deduplicates explicit login, and lazy-loads secondary student tabs', () => {
  const appSrc = readSource('src/App.tsx');

  // Scope set before resolveUserRole inside onAuthStateChanged
  const authChangeStart = appSrc.indexOf('const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {');
  const authChangeSlice = appSrc.slice(authChangeStart, authChangeStart + 3000);
  const scopeBeforeResolve = authChangeSlice.indexOf('setSharedCacheUserScope(firebaseUser.uid);');
  const resolveInAuthChange = authChangeSlice.indexOf('await resolveUserRole(cleanEmail, undefined, firebaseUser.uid);');
  assert.ok(
    scopeBeforeResolve !== -1 && resolveInAuthChange > scopeBeforeResolve,
    'onAuthStateChanged must set shared cache user scope before calling resolveUserRole'
  );

  // Preload immediately and avoid duplicate handleLoginSuccess after explicit login
  assert.ok(authChangeSlice.includes("preloadPortalBundleForRole('master_admin')"));
  assert.ok(authChangeSlice.includes('preloadPortalBundleForRole(resolution.role, hashMode)'));
  assert.ok(authChangeSlice.includes('justLoggedInExplicitly'));
  assert.ok(appSrc.includes('lastExplicitLoginRef'));
  assert.ok(appSrc.includes('onPreloadRole={preloadPortalBundleForRole}'));

  // Secondary student screens lazy-loaded; LoginScreen and HomeScreen remain eager
  assert.ok(appSrc.includes("import { LoginScreen } from './components/screens/LoginScreen';"));
  assert.ok(appSrc.includes("import { HomeScreen } from './components/screens/HomeScreen';"));
  assert.ok(appSrc.includes("const ScheduleScreen = lazy("));
  assert.ok(appSrc.includes("const ClassesScreen = lazy("));
  assert.ok(appSrc.includes("const AssignmentsScreen = lazy("));
  assert.ok(appSrc.includes("const ProgressScreen = lazy("));
  assert.ok(appSrc.includes("const ProfileScreen = lazy("));
});

test('AdminLayout, TeacherLayout, and CRLayout keep dashboards eager and lazy-load secondary views and heavy PDF modules', () => {
  const adminSrc = readSource('src/components/admin/AdminLayout.tsx');
  const teacherSrc = readSource('src/components/teacher/TeacherLayout.tsx');
  const crSrc = readSource('src/components/cr/CRLayout.tsx');

  // AdminLayout: Dashboard eager, secondary views lazy
  assert.ok(adminSrc.includes("import { AdminDashboardOverview } from './AdminDashboardOverview';"));
  assert.ok(adminSrc.includes('const UserManagementView = lazy('));
  assert.ok(adminSrc.includes('const SystemActivityLogsView = lazy('));
  assert.ok(adminSrc.includes('const DangerZoneResetView = lazy('));
  assert.ok(adminSrc.includes('const FirestoreClientDiagnosticsModal = lazy('));
  assert.ok(adminSrc.includes('<Suspense fallback={<AdminTabLoadingFallback />}>'));

  // TeacherLayout: Dashboard eager, submissions/secondary views lazy (keeps vendor-pdf off initial load)
  assert.ok(teacherSrc.includes("import { TeacherDashboardView } from './TeacherDashboardView';"));
  assert.equal(teacherSrc.includes('TeacherQuizzesView'), false);
  assert.ok(teacherSrc.includes('const TeacherSubmissionsView = lazy('));
  assert.ok(teacherSrc.includes('const TeacherAssignmentsView = lazy('));
  assert.ok(teacherSrc.includes('const TeacherTodaysClassesView = lazy('));
  assert.ok(teacherSrc.includes('<Suspense fallback={<TeacherTabLoadingFallback />}>'));

  // CRLayout: Dashboard eager, planner & PDF report views lazy (keeps vendor-pdf off initial load)
  assert.ok(crSrc.includes("import { CRDashboardView } from './CRDashboardView';"));
  assert.ok(crSrc.includes('const CRAttendanceMarkingView = lazy('));
  assert.ok(crSrc.includes('const CRSchedulePlannerView = lazy('));
  assert.ok(crSrc.includes('const CRWeeklyReportView = lazy('));
  assert.ok(crSrc.includes('const CRMonthlyReportView = lazy('));
  assert.ok(crSrc.includes('const CRAttendanceHistoryView = lazy('));
  assert.ok(crSrc.includes('<Suspense fallback={<CRTabLoadingFallback />}>'));
});
