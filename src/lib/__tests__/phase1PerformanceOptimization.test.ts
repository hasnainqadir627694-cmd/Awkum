import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_RECENT_EVENTS,
  getClientFirestoreMetricsSnapshot,
  recordListenerStart,
  recordOneShotRead,
  resetClientFirestoreMetrics,
  setClientMetricsRole,
} from '../clientFirestoreMetrics';
import { computeLocalizedClassCountdown } from '../../hooks/useLiveScheduleState';

const ROOT = process.cwd();

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('Phase 1 (1): App.tsx lazy-loads Admin, Teacher, CR portals and heavy tools without preloading them for Students', () => {
  const appSrc = readSource('src/App.tsx');

  // Heavy portal layouts & tools must NOT be statically imported in App.tsx
  assert.equal(/import\s*\{[^}]*AdminLayout[^}]*\}\s*from/.test(appSrc), false);
  assert.equal(/import\s*\{[^}]*TeacherLayout[^}]*\}\s*from/.test(appSrc), false);
  assert.equal(/import\s*\{[^}]*CRLayout[^}]*\}\s*from/.test(appSrc), false);
  assert.equal(/import\s*\{[^}]*FirestoreClientDiagnosticsModal[^}]*\}\s*from/.test(appSrc), false);
  assert.equal(/import\s*\{[^}]*CRAccessGrantedModal[^}]*\}\s*from/.test(appSrc), false);
  assert.equal(/import\s*\{[^}]*TeacherAccessRevokedScreen[^}]*\}\s*from/.test(appSrc), false);

  // Must use React.lazy + Suspense + ErrorBoundary
  assert.ok(appSrc.includes('const AdminLayout = lazy(loadAdminLayout)'));
  assert.ok(appSrc.includes('const TeacherLayout = lazy(loadTeacherLayout)'));
  assert.ok(appSrc.includes('const CRLayout = lazy(loadCRLayout)'));
  assert.ok(appSrc.includes('const FirestoreClientDiagnosticsModal = lazy('));
  assert.ok(appSrc.includes('<PortalChunkErrorBoundary>'));
  assert.ok(appSrc.includes('<Suspense fallback={<PortalLoadingFallback'));

  // preloadPortalBundleForRole must gate CR preload to mode === 'cr' and never preload Admin/Teacher for students
  const preloadMatch = appSrc.match(/function preloadPortalBundleForRole[\s\S]*?\n\}/);
  assert.ok(preloadMatch, 'preloadPortalBundleForRole must exist in App.tsx');
  assert.ok(preloadMatch[0].includes("role === 'master_admin'"));
  assert.ok(preloadMatch[0].includes("role === 'teacher'"));
  assert.ok(preloadMatch[0].includes("mode === 'cr'"));
});

test('Phase 1 (2): 1-second countdown timer is isolated out of App.tsx into useLiveScheduleState and LiveClassCountdown', () => {
  const appSrc = readSource('src/App.tsx');
  const homeSrc = readSource('src/components/screens/HomeScreen.tsx');
  const crDashSrc = readSource('src/components/cr/CRDashboardView.tsx');
  const hookSrc = readSource('src/hooks/useLiveScheduleState.ts');
  const badgeSrc = readSource('src/components/common/LiveClassCountdown.tsx');

  // App.tsx must NOT run a 1-second setInterval or calculateLiveScheduleState directly
  assert.equal(appSrc.includes('setInterval('), false, 'App.tsx must not run setInterval');
  assert.equal(
    appSrc.includes('calculateLiveScheduleState'),
    false,
    'App.tsx must delegate schedule state calculation to useLiveScheduleState'
  );
  assert.ok(appSrc.includes('useLiveScheduleState('));

  // Hook must use boundary setTimeout rather than 1000ms polling
  assert.equal(hookSrc.includes('setInterval('), false, 'useLiveScheduleState must not poll via setInterval');
  assert.ok(hookSrc.includes('setTimeout('), 'useLiveScheduleState must schedule exact boundary timeouts');

  // Leaf countdown components isolate 1-second ticks away from parent trees
  assert.ok(badgeSrc.includes('setInterval(sync, 1000)'));
  assert.ok(homeSrc.includes('<LiveClassCountdownBadge'));
  assert.ok(homeSrc.includes('<LiveClassProgressBar'));
  assert.ok(crDashSrc.includes('<LiveClassStartsInTag'));

  // Verify deterministic Karachi-time countdown helper across active and upcoming states
  // 09:15 PKT = 04:15 UTC
  const duringClass = new Date('2026-11-23T04:15:00.000Z');
  const activeSnap = computeLocalizedClassCountdown('09:00', '10:30', 'active', duringClass);
  assert.equal(activeSnap.formatted, '1h 15m');
  assert.equal(Math.round(activeSnap.progressPercentage), 17);
  assert.equal(activeSnap.boundaryCrossed, false);

  // 10:30 PKT = 05:30 UTC (end boundary reached)
  const atEnd = new Date('2026-11-23T05:30:00.000Z');
  const endedSnap = computeLocalizedClassCountdown('09:00', '10:30', 'active', atEnd);
  assert.equal(endedSnap.formatted, '0m');
  assert.equal(endedSnap.boundaryCrossed, true);

  // 08:45 PKT = 03:45 UTC (15m before 09:00 class)
  const beforeClass = new Date('2026-11-23T03:45:00.000Z');
  const upcomingSnap = computeLocalizedClassCountdown('09:00', '10:30', 'starts_in', beforeClass);
  assert.equal(upcomingSnap.formatted, '15m');
  assert.equal(upcomingSnap.boundaryCrossed, false);
});

test('Phase 1 (3): clientFirestoreMetrics caps recentEvents at 200 FIFO items while preserving cumulative counters, PII scrubbing, and warning accuracy', () => {
  assert.equal(MAX_RECENT_EVENTS, 200);

  resetClientFirestoreMetrics();
  setClientMetricsRole('student');

  // Record an early unbounded snapshot (>200 docs) and 5 manual refreshes BEFORE pushing 250 more events
  const earlyUnbounded = recordListenerStart({
    collection: 'earlyCollection',
    label: 'early_bounded_100',
    source: 'student.test@awkum.edu.pk',
  });
  earlyUnbounded.recordSnapshot(240, false);
  earlyUnbounded.recordEnd();

  for (let i = 0; i < 5; i += 1) {
    recordOneShotRead({
      collection: 'assignments',
      label: 'student_assignments_section_100',
      source: 'studentContentRefreshService',
      operation: 'getDocs',
      docCount: 3,
      fromCache: false,
      fetchMode: 'manual',
    });
  }

  // Push 260 more events so early events rotate completely out of the 200-capacity FIFO ring buffer
  for (let i = 1; i <= 260; i += 1) {
    recordOneShotRead({
      collection: 'documents',
      label: `doc_batch_${i}_10`,
      source: 'ringTest',
      operation: 'getDocs',
      docCount: 1,
      fromCache: i % 2 === 0,
      fetchMode: 'manual',
    });
  }

  const snap = getClientFirestoreMetricsSnapshot();

  // Ring buffer strictly capped at 200 events in FIFO chronological order (latest 200 batches: 61..260)
  assert.equal(snap.recentEvents.length, 200);
  assert.equal(snap.recentEvents[0].label, 'doc_batch_61_10');
  assert.equal(snap.recentEvents[199].label, 'doc_batch_260_10');

  // Cumulative counters remain exact beyond the 200-event window
  assert.equal(snap.totalListenerStarts, 1);
  assert.equal(snap.totalListenerEnds, 1);
  assert.equal(snap.totalOneShotReads, 265);
  assert.equal(snap.manualRefreshCount, 265);
  assert.equal(snap.totalCacheSnapshots, 130);
  assert.equal(snap.totalServerSnapshots, 136); // 1 listener snapshot + 5 assignments + 130 odd docs
  assert.equal(snap.totalDocsReturned, 240 + 15 + 260);

  // Warning accuracy must survive ring buffer eviction:
  // - earlyUnbounded (240 docs) is still flagged
  // - early manual refreshes on assignments must NOT turn into false repeatedQueryWarnings
  assert.equal(snap.unboundedQueryWarnings.length, 1);
  assert.equal(snap.unboundedQueryWarnings[0].collection, 'earlyCollection');
  assert.equal(snap.repeatedQueryWarnings.length, 0);

  // PII scrubbing still enforced
  assert.equal(JSON.stringify(snap).includes('student.test@awkum.edu.pk'), false);
});
