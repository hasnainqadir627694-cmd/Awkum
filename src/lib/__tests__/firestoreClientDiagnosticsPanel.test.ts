import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  getClientFirestoreMetricsSnapshot,
  recordListenerStart,
  recordOneShotRead,
  recordSharedSubscriptionHit,
  resetClientFirestoreMetrics,
  setClientMetricsRole,
} from '../clientFirestoreMetrics';
import { readCurrentSessionFirestoreMetrics } from '../../components/common/FirestoreClientDiagnosticsModal';

const ROOT = process.cwd();

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('clientFirestoreMetrics exposes lastResetAtMs, unboundedQueryWarnings, and repeatedQueryWarnings with zero PII', () => {
  resetClientFirestoreMetrics();
  setClientMetricsRole('cr');

  // Normal bounded listener -> zero warnings
  const normal = recordListenerStart({
    collection: 'subjects',
    label: 'section_subjects_60',
    source: 'subjectService.subscribeToCurriculumSubjects',
  });
  normal.recordSnapshot(6, true);
  normal.recordSnapshot(6, false);
  recordSharedSubscriptionHit({
    collection: 'subjects',
    label: 'section_subjects_60',
    source: 'subjectService.subscribeToCurriculumSubjects',
  });

  const cleanSnap = getClientFirestoreMetricsSnapshot();
  assert.equal(cleanSnap.estimated, true);
  assert.equal(cleanSnap.currentRole, 'cr');
  assert.ok(cleanSnap.lastResetAtMs > 0);
  assert.equal(cleanSnap.activeListenerCount, 1);
  assert.equal(cleanSnap.deduplicatedListenerHits, 1);
  assert.equal(cleanSnap.unboundedQueryWarnings.length, 0);
  assert.equal(cleanSnap.repeatedQueryWarnings.length, 0);

  // Trigger an unbounded warning (>= 200 docs in single read) and repeated listener warning (>= 3 starts)
  for (let i = 0; i < 3; i++) {
    const churn = recordListenerStart({
      collection: 'assignments',
      label: 'student_assignments_100',
      source: 'test.churn',
    });
    churn.recordSnapshot(10, false);
    churn.recordEnd();
  }
  recordOneShotRead({
    collection: 'users',
    label: 'users_scan_unbounded',
    source: 'test.student@awkum.edu.pk',
    operation: 'getDocs',
    docCount: 240,
    fromCache: false,
  });

  const warnedSnap = getClientFirestoreMetricsSnapshot();
  assert.equal(warnedSnap.unboundedQueryWarnings.length, 1);
  assert.equal(warnedSnap.unboundedQueryWarnings[0].collection, 'users');
  assert.equal(warnedSnap.repeatedQueryWarnings.length, 1);
  assert.equal(warnedSnap.repeatedQueryWarnings[0].collection, 'assignments');
  assert.equal(warnedSnap.repeatedQueryWarnings[0].count, 3);

  // Ensure zero email PII leaked into warnings or snapshot
  const serialized = JSON.stringify(warnedSnap);
  assert.equal(serialized.includes('student@awkum.edu.pk'), false);

  normal.recordEnd();
});

test('resetClientFirestoreMetrics clears session counts and prevents cross-user metric exposure', () => {
  resetClientFirestoreMetrics();
  setClientMetricsRole('teacher');

  const h = recordListenerStart({
    collection: 'assignments',
    label: 'teacher_assignments_60',
    source: 'teacherService',
  });
  h.recordSnapshot(15, false);
  h.recordEnd();

  const before = getClientFirestoreMetricsSnapshot();
  assert.equal(before.totalListenerStarts, 1);
  assert.equal(before.totalDocsReturned, 15);

  resetClientFirestoreMetrics();
  setClientMetricsRole('student');

  const after = getClientFirestoreMetricsSnapshot();
  assert.equal(after.currentRole, 'student');
  assert.equal(after.activeListenerCount, 0);
  assert.equal(after.totalListenerStarts, 0);
  assert.equal(after.totalDocsReturned, 0);
  assert.equal(after.topConsumers.length, 0);
  assert.ok(after.lastResetAtMs >= before.lastResetAtMs);
});

test('readCurrentSessionFirestoreMetrics delegates to window.__AWKUM_FIRESTORE_METRICS__ without creating listeners', () => {
  resetClientFirestoreMetrics();
  setClientMetricsRole('master_admin');

  const beforeListeners = getClientFirestoreMetricsSnapshot().totalListenerStarts;
  const snap = readCurrentSessionFirestoreMetrics();
  const afterListeners = getClientFirestoreMetricsSnapshot().totalListenerStarts;

  assert.equal(snap.estimated, true);
  assert.equal(snap.currentRole, 'master_admin');
  assert.equal(afterListeners, beforeListeners, 'Reading diagnostics must register 0 listeners');
});

test('FirestoreClientDiagnosticsModal is strictly read-only, zero-Firestore, PII-free, and uses existing telemetry', () => {
  const modalSrc = readSource('src/components/common/FirestoreClientDiagnosticsModal.tsx');

  // Must NOT import or call any Firestore read/write/listener APIs or persist to storage
  assert.equal(modalSrc.includes('firebase/firestore'), false);
  assert.equal(modalSrc.includes('onSnapshot'), false);
  assert.equal(modalSrc.includes('getDocs'), false);
  assert.equal(modalSrc.includes('getDoc'), false);
  assert.equal(modalSrc.includes('setDoc'), false);
  assert.equal(modalSrc.includes('addDoc'), false);
  assert.equal(modalSrc.includes('updateDoc'), false);
  assert.equal(modalSrc.includes('localStorage'), false);

  // Must read exclusively via window.__AWKUM_FIRESTORE_METRICS__
  assert.ok(modalSrc.includes('__AWKUM_FIRESTORE_METRICS__'));

  // Must display all required telemetry fields, Refresh Metrics button, and Estimate vs Billing distinction
  const requiredLabels = [
    'Active Listeners',
    'Creations / Removals',
    'Shared Deduplications',
    'Query Operations',
    'Documents Returned',
    'Cache vs. Server',
    'Unbounded Query Warnings',
    'Repeated Query Warnings',
    'Current Portal Role',
    'Metrics Reset Time',
    'Refresh Metrics',
    'Client Telemetry Estimate',
  ];
  for (const label of requiredLabels) {
    assert.ok(modalSrc.includes(label), `Modal must render "${label}"`);
  }
});

test('All four portals (Student, CR/GR, Teacher, Master Admin) expose Firestore Diagnostics safely', () => {
  const appSrc = readSource('src/App.tsx');
  const sideDrawerSrc = readSource('src/components/common/SideDrawer.tsx');
  const desktopSidebarSrc = readSource('src/components/common/StudentDesktopSidebar.tsx');
  const crLayoutSrc = readSource('src/components/cr/CRLayout.tsx');
  const crDrawerSrc = readSource('src/components/cr/CRSideDrawer.tsx');
  const teacherLayoutSrc = readSource('src/components/teacher/TeacherLayout.tsx');
  const adminLayoutSrc = readSource('src/components/admin/AdminLayout.tsx');

  // Student Portal + session reset isolation on logout & account switch
  assert.ok(appSrc.includes('<FirestoreClientDiagnosticsModal'));
  assert.ok(appSrc.includes('resetClientFirestoreMetrics()'));
  assert.equal(sideDrawerSrc.includes('Coordination Hub &amp; Q&amp;A'), false);
  assert.equal(sideDrawerSrc.includes('Coordination Hub & Q&A'), false);
  assert.equal(sideDrawerSrc.includes('Portal Preferences'), false);
  assert.equal(sideDrawerSrc.includes('Firestore Diagnostics'), false);
  assert.equal(sideDrawerSrc.includes('Cloud & Firebase Status'), false);
  assert.ok(desktopSidebarSrc.includes('Firestore Diagnostics'));

  // CR/GR Portal
  assert.ok(crLayoutSrc.includes('<FirestoreClientDiagnosticsModal'));
  assert.ok(crDrawerSrc.includes('Firestore Diagnostics'));

  // Teacher Portal
  assert.ok(teacherLayoutSrc.includes('<FirestoreClientDiagnosticsModal'));
  assert.ok(teacherLayoutSrc.includes('Firestore Diagnostics'));

  // Master Admin Portal
  assert.ok(adminLayoutSrc.includes('<FirestoreClientDiagnosticsModal'));
  assert.ok(adminLayoutSrc.includes('Firestore Diagnostics'));
});

test('clientFirestoreMetrics tracks manualRefreshCount, initialFetchCount, serverFetchCount, and exempts manual refreshes from repeatedQueryWarnings', () => {
  resetClientFirestoreMetrics();
  setClientMetricsRole('student');

  recordOneShotRead({
    collection: 'assignments',
    label: 'student_assignments_section_100',
    source: 'studentContentRefreshService',
    operation: 'getDocs',
    docCount: 12,
    fromCache: false,
    fetchMode: 'initial',
  });

  // Clicking manual Refresh 5 times must NOT emit a false repeatedQueryWarning
  for (let i = 0; i < 5; i++) {
    recordOneShotRead({
      collection: 'assignments',
      label: 'student_assignments_section_100',
      source: 'studentContentRefreshService',
      operation: 'getDocs',
      docCount: 12,
      fromCache: false,
      fetchMode: 'manual',
    });
  }

  const snap = getClientFirestoreMetricsSnapshot();
  assert.equal(snap.initialFetchCount, 1);
  assert.equal(snap.manualRefreshCount, 5);
  assert.equal(snap.serverFetchCount, 6);
  assert.equal(snap.cacheHitCount, 0);
  assert.equal(snap.repeatedQueryWarnings.length, 0);
});
