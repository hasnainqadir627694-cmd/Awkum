import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  HEARTBEAT_INTERVAL_MS,
  checkAndExecuteHeartbeatSync,
  getLastHeartbeatSyncAt,
  subscribeHeartbeatSync,
} from '../heartbeatSync';

function readSrc(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

test('auditLogs and roleAuditLogs use bounded on-demand fetches instead of live onSnapshot listeners', () => {
  const authServiceSrc = readSrc('src/lib/authService.ts');
  const adminLayoutSrc = readSrc('src/components/admin/AdminLayout.tsx');
  const dashSrc = readSrc('src/components/admin/AdminDashboardOverview.tsx');
  const logsViewSrc = readSrc('src/components/admin/SystemActivityLogsView.tsx');

  assert.equal(
    authServiceSrc.includes('subscribeToAuditLogs'),
    false,
    'authService must not export or open live subscribeToAuditLogs listener'
  );
  assert.ok(
    authServiceSrc.includes('export async function fetchAuditLogs(') &&
      authServiceSrc.includes('export async function fetchRoleAuditLogs('),
    'authService must provide on-demand fetchAuditLogs and fetchRoleAuditLogs helpers'
  );
  assert.equal(
    /onSnapshot\([^)]*(auditLogs|roleAuditLogs)/.test(authServiceSrc),
    false,
    'authService must not attach onSnapshot to auditLogs or roleAuditLogs'
  );

  // Session resume login events must not generate auditLogs writes
  assert.ok(
    authServiceSrc.includes("if (method !== 'session')"),
    'recordUserLoginEvent must skip writing auditLogs when method === session'
  );

  assert.equal(
    adminLayoutSrc.includes('subscribeToAuditLogs'),
    false,
    'AdminLayout must not subscribe to auditLogs in real time'
  );
  assert.ok(
    dashSrc.includes('onRefreshAuditLogs') && logsViewSrc.includes('onRefreshLogs'),
    'Dashboard and SystemActivityLogsView must expose manual Refresh controls'
  );
  assert.ok(
    logsViewSrc.includes("activeLogTab === 'roles'"),
    'SystemActivityLogsView must include a Role History tab backed by on-demand roleAuditLogs'
  );
});

test('subjectRevocationHistory removes all live listeners and fetches lazily on modal/drawer open', () => {
  const subjectServiceSrc = readSrc('src/lib/subjectService.ts');
  const subjectsViewSrc = readSrc('src/components/admin/SubjectsManagementView.tsx');
  const assignmentsViewSrc = readSrc('src/components/admin/TeacherAssignmentsView.tsx');
  const drawerSrc = readSrc('src/components/admin/TeacherProfileDrawerModal.tsx');

  for (const symbol of [
    'subscribeToAllSubjectRevocationHistory',
    'subscribeToSubjectRevocationHistory',
  ]) {
    assert.equal(subjectServiceSrc.includes(symbol), false, `subjectService must remove ${symbol}`);
    assert.equal(subjectsViewSrc.includes(symbol), false, `SubjectsManagementView must remove ${symbol}`);
    assert.equal(assignmentsViewSrc.includes(symbol), false, `TeacherAssignmentsView must remove ${symbol}`);
  }

  assert.ok(
    subjectServiceSrc.includes('export async function getSubjectRevocationHistory(') &&
      subjectServiceSrc.includes('export async function getTeacherRevocationHistory('),
    'subjectService must expose on-demand getSubjectRevocationHistory and getTeacherRevocationHistory'
  );
  assert.ok(
    subjectsViewSrc.includes('openReactivateModalWithHistory') &&
      subjectsViewSrc.includes('getSubjectRevocationHistory('),
    'SubjectsManagementView must fetch revocation history lazily for History and Reactivate modals'
  );
  assert.ok(
    assignmentsViewSrc.includes('getSubjectRevocationHistory(') &&
      assignmentsViewSrc.includes('getTeacherRevocationHistory('),
    'TeacherAssignmentsView must fetch revocation history lazily for offering/profile drawers'
  );
  assert.ok(
    drawerSrc.includes('revocationHistory') && drawerSrc.includes('isLoadingHistory'),
    'TeacherProfileDrawerModal must display lazy-loaded revocation history state'
  );
});

test('academicCalendar and non-urgent notices load on boot + 6-hour heartbeat without onSnapshot listeners', () => {
  const calServiceSrc = readSrc('src/lib/academicCalendarService.ts');
  const appSrc = readSrc('src/App.tsx');
  const adminCalSrc = readSrc('src/components/admin/AcademicCalendarView.tsx');
  const crPlannerSrc = readSrc('src/components/cr/CRSchedulePlannerView.tsx');

  for (const removed of [
    'subscribeToAcademicCalendarSettings',
    'subscribeToAcademicCalendarEntries',
  ]) {
    assert.equal(calServiceSrc.includes(removed), false, `academicCalendarService must remove ${removed}`);
    assert.equal(appSrc.includes(removed), false, `App.tsx must remove ${removed}`);
    assert.equal(adminCalSrc.includes(removed), false, `AcademicCalendarView must remove ${removed}`);
    assert.equal(crPlannerSrc.includes(removed), false, `CRSchedulePlannerView must remove ${removed}`);
  }

  assert.ok(
    calServiceSrc.includes('export async function fetchAcademicCalendarBundle(') &&
      calServiceSrc.includes('export async function fetchInstitutionalNoticesOnce('),
    'academicCalendarService must export boot/heartbeat fetchAcademicCalendarBundle and fetchInstitutionalNoticesOnce'
  );
  assert.equal(
    /onSnapshot\([^)]*notices/.test(calServiceSrc),
    false,
    'academicCalendarService must never open onSnapshot on institutional notices'
  );
  assert.ok(
    appSrc.includes('subscribeHeartbeatSync') &&
      adminCalSrc.includes('subscribeHeartbeatSync') &&
      crPlannerSrc.includes('subscribeHeartbeatSync'),
    'App, AcademicCalendarView, and CRSchedulePlannerView must subscribe to the 6-hour heartbeat'
  );
  assert.ok(
    adminCalSrc.includes('loadCalendarData(true)') && crPlannerSrc.includes('loadInstitutionalCalendar(true)'),
    'Admin AcademicCalendarView and CRSchedulePlannerView must expose manual Refresh buttons'
  );
});

test('critical real-time listeners (subjectInvitations, academicClasses, sections, scheduleOverrides) remain intact', () => {
  const inviteSvc = readSrc('src/lib/teacherInvitationService.ts');
  const structureSvc = readSrc('src/lib/academicStructureService.ts');
  const scheduleSvc = readSrc('src/lib/scheduleService.ts');
  const cacheSrc = readSrc('src/lib/firestoreSharedCache.ts');

  assert.ok(
    inviteSvc.includes('subscribeToSubjectInvitations') && inviteSvc.includes('onSnapshot'),
    'subjectInvitations real-time subscription must remain intact'
  );
  assert.ok(
    structureSvc.includes('subscribeToAcademicClasses') &&
      structureSvc.includes('subscribeToAcademicSections') &&
      structureSvc.includes('onSnapshot'),
    'registration academicClasses and sections real-time subscriptions must remain intact'
  );
  assert.ok(
    scheduleSvc.includes('subscribeToScheduleOverrides') && scheduleSvc.includes('onSnapshot'),
    'urgent scheduleOverrides real-time subscription must remain intact'
  );
  assert.ok(
    cacheSrc.includes("activeChannel.metrics?.collection === 'scheduleOverrides'"),
    'scheduleOverrides must remain exempt from academic hours throttling for urgent cancellation/reschedule alerts'
  );
});

test('heartbeatSync dispatches listeners when 6-hour checkpoint lapses and skips within window', () => {
  const originalLocalStorage = (globalThis as any).localStorage;
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };

  let dispatchCount = 0;
  let callbackCount = 0;
  const unsub = subscribeHeartbeatSync(() => {
    dispatchCount += 1;
  });

  try {
    // First boot triggers sync immediately and records timestamp
    const firstTriggered = checkAndExecuteHeartbeatSync(() => {
      callbackCount += 1;
    });
    assert.equal(firstTriggered, true);
    assert.equal(dispatchCount, 1);
    assert.equal(callbackCount, 1);
    assert.ok(getLastHeartbeatSyncAt() > 0);

    // Immediate re-check within 6 hours must not trigger
    const secondTriggered = checkAndExecuteHeartbeatSync(() => {
      callbackCount += 1;
    });
    assert.equal(secondTriggered, false);
    assert.equal(dispatchCount, 1);
    assert.equal(callbackCount, 1);

    // Simulate expired timestamp (> 6 hours ago)
    store.set('awkum_last_heartbeat_sync_ts', String(Date.now() - HEARTBEAT_INTERVAL_MS - 1000));
    const thirdTriggered = checkAndExecuteHeartbeatSync(() => {
      callbackCount += 1;
    });
    assert.equal(thirdTriggered, true);
    assert.equal(dispatchCount, 2);
    assert.equal(callbackCount, 2);
  } finally {
    unsub();
    if (originalLocalStorage === undefined) {
      delete (globalThis as any).localStorage;
    } else {
      (globalThis as any).localStorage = originalLocalStorage;
    }
  }
});
