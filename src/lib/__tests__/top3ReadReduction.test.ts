import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  shouldRunTeacherRoleQueriesForUserDoc,
  shouldVerifyRepAssignmentOnBoot,
} from '../authService';
import {
  ATTENDANCE_LIVE_WINDOW_DAYS,
  getRollingAttendanceCutoffDateStr,
  mergeAttendanceSessionWindows,
  type AttendanceSession,
} from '../attendanceService';
import {
  buildAllSectionContentSyncKeys,
  buildSectionContentSyncKey,
  evaluateSectionContentSyncDecision,
  resolveSyncTimestampForChannel,
} from '../sectionContentSyncService';
import {
  clearAllInstantHydrationCaches,
  readInstantStudentPortalSnapshot,
  saveInstantStudentPortalSnapshot,
  type StorageLike,
} from '../instantHydrationCache';

const ROOT = process.cwd();

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function createMemoryStorage(): StorageLike {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
  };
}

test('Opt C (Lean Boot Role Checks): skips teacher/invite/rep boot queries for regular students while preserving privileged, unknown, and invite flows', () => {
  const regularStudent = {
    role: 'student',
    roles: ['student'],
    isCR: false,
    crStatus: 'none',
    isGR: false,
    grStatus: 'none',
    teacherStatus: 'none',
  };

  assert.equal(shouldRunTeacherRoleQueriesForUserDoc(regularStudent), false);
  assert.equal(shouldVerifyRepAssignmentOnBoot(regularStudent, null, 'cr'), false);
  assert.equal(shouldVerifyRepAssignmentOnBoot(regularStudent, null, 'gr'), false);

  // Explicit invite claim override always runs full teacher/invite checks even on an existing student doc
  assert.equal(
    shouldRunTeacherRoleQueriesForUserDoc(regularStudent, null, { checkTeacherInvite: true }),
    true
  );

  // CR and GR student accounts verify only their respective rep assignment, skipping teacher queries
  const activeCR = { ...regularStudent, role: 'cr', roles: ['student', 'cr'], isCR: true, crStatus: 'active' };
  assert.equal(shouldVerifyRepAssignmentOnBoot(activeCR, null, 'cr'), true);
  assert.equal(shouldVerifyRepAssignmentOnBoot(activeCR, null, 'gr'), false);
  assert.equal(shouldRunTeacherRoleQueriesForUserDoc(activeCR), false);

  const activeGR = { ...regularStudent, role: 'gr', roles: ['student', 'gr'], isGR: true, grStatus: 'active' };
  assert.equal(shouldVerifyRepAssignmentOnBoot(activeGR, null, 'gr'), true);
  assert.equal(shouldVerifyRepAssignmentOnBoot(activeGR, null, 'cr'), false);
  assert.equal(shouldRunTeacherRoleQueriesForUserDoc(activeGR), false);

  // Teacher, pending verification, pending invite, or revoked teacher always trigger teacher checks
  assert.equal(shouldRunTeacherRoleQueriesForUserDoc({ role: 'teacher' }), true);
  assert.equal(shouldRunTeacherRoleQueriesForUserDoc({ ...regularStudent, teacherStatus: 'revoked' }), true);
  assert.equal(
    shouldRunTeacherRoleQueriesForUserDoc({ ...regularStudent, teacherStatus: 'registration_pending_verification' }),
    true
  );
  assert.equal(shouldRunTeacherRoleQueriesForUserDoc({ ...regularStudent, pendingInvitationId: 'inv_123' }), true);

  // Missing or soft-deleted profile runs full checks cleanly
  assert.equal(shouldRunTeacherRoleQueriesForUserDoc(null, null), true);
  assert.equal(shouldVerifyRepAssignmentOnBoot(null, null, 'cr'), true);
  assert.equal(shouldRunTeacherRoleQueriesForUserDoc({ status: 'deleted', deleted: true }, null), true);
});

test('Opt A (Rolling 14-Day Attendance Window): computes exact cutoff dates and merges archive + live windows without losing semester totals', () => {
  assert.equal(ATTENDANCE_LIVE_WINDOW_DAYS, 14);
  assert.equal(getRollingAttendanceCutoffDateStr(14, '2026-12-16'), '2026-12-03');
  assert.equal(getRollingAttendanceCutoffDateStr(14, '2026-01-05'), '2025-12-23');

  const makeSession = (id: string, date: string, presentCount: number): AttendanceSession => ({
    id,
    classId: 'BSSE 1A',
    date,
    displayDate: date,
    dayOfWeek: 'Mon',
    recordedByUid: 'cr_1',
    recordedByName: 'CR',
    recordedByEmail: 'cr@awkum.edu.pk',
    totalEnrolled: 40,
    presentCount,
    absentCount: 40 - presentCount,
    attendancePercentage: Math.round((presentCount / 40) * 100),
    finalized: true,
    finalizedAt: `${date}T10:00:00.000Z`,
    records: {},
    pdfReportStatus: 'pending',
  });

  const archive = [
    makeSession('s_nov_10', '2026-11-10', 32),
    makeSession('s_dec_03', '2026-12-03', 30), // same ID corrected in live window
  ];
  const live = [
    makeSession('s_dec_03', '2026-12-03', 35), // live edit/correction must overwrite archive copy
    makeSession('s_dec_16', '2026-12-16', 38),
  ];

  const merged = mergeAttendanceSessionWindows(archive, live);
  assert.equal(merged.length, 3);
  assert.deepEqual(
    merged.map((s) => s.id),
    ['s_dec_16', 's_dec_03', 's_nov_10']
  );
  assert.equal(merged.find((s) => s.id === 's_dec_03')?.presentCount, 35);
});

test('Opt B (Cache-First Coursework + Sync Signals): deterministic keys, 0-read skip when signal matches, auto-sync on newer signal/delete, and strict manual override', () => {
  assert.equal(
    buildSectionContentSyncKey({ sectionId: 'sec_bsse_1a', classId: 'BSSE 1A' }),
    'sec_sec_bsse_1a'
  );
  assert.equal(
    buildSectionContentSyncKey({ classId: 'BSSE 1A' }),
    'cls_bsse_1a'
  );
  assert.equal(buildSectionContentSyncKey({ classId: 'all' }), '');

  assert.deepEqual(
    buildAllSectionContentSyncKeys({ sectionId: 'sec_bsse_1a', classId: 'BSSE 1A' }),
    ['sec_sec_bsse_1a', 'cls_bsse_1a']
  );

  const sampleSync = {
    assignmentsUpdatedAtMs: 1765900100000,
    documentsUpdatedAtMs: 1765900200000,
    attendanceHistoryRevisedAtMs: 1765900300000,
  };
  assert.equal(resolveSyncTimestampForChannel(sampleSync, 'assignments'), 1765900100000);
  assert.equal(resolveSyncTimestampForChannel(sampleSync, 'documents'), 1765900200000);
  assert.equal(resolveSyncTimestampForChannel(sampleSync, 'attendanceHistory'), 1765900300000);

  // Cached items + matching remote signal -> 0 Firestore reads
  const matchDecision = evaluateSectionContentSyncDecision({
    mode: 'initial',
    hasCachedItems: true,
    localSyncedVersionMs: 1765900100000,
    remoteSignalVersionMs: 1765900100000,
  });
  assert.equal(matchDecision.shouldFetchFromFirestore, false);
  assert.equal(matchDecision.reason, 'cache_matches_signal');

  // Cached items + no remote sync doc yet -> replay cache cleanly without forced boot read
  const noRemoteDecision = evaluateSectionContentSyncDecision({
    mode: 'initial',
    hasCachedItems: true,
    localSyncedVersionMs: 1765900000000,
    remoteSignalVersionMs: 0,
  });
  assert.equal(noRemoteDecision.shouldFetchFromFirestore, false);
  assert.equal(noRemoteDecision.reason, 'no_remote_signal_cached');

  // Newer remote timestamp (publish, edit, or hard delete) triggers server-backed refresh
  const newerDecision = evaluateSectionContentSyncDecision({
    mode: 'initial',
    hasCachedItems: true,
    localSyncedVersionMs: 1765900100000,
    remoteSignalVersionMs: 1765900999000,
  });
  assert.equal(newerDecision.shouldFetchFromFirestore, true);
  assert.equal(newerDecision.reason, 'remote_signal_newer');

  // Missing local cache triggers initial fetch
  const missingCacheDecision = evaluateSectionContentSyncDecision({
    mode: 'initial',
    hasCachedItems: false,
    localSyncedVersionMs: null,
    remoteSignalVersionMs: 0,
  });
  assert.equal(missingCacheDecision.shouldFetchFromFirestore, true);
  assert.equal(missingCacheDecision.reason, 'missing_local_cache');

  // Explicit manual Refresh always bypasses signal & fetches from server
  const manualDecision = evaluateSectionContentSyncDecision({
    mode: 'manual',
    hasCachedItems: true,
    localSyncedVersionMs: 9999999999999,
    remoteSignalVersionMs: 100,
  });
  assert.equal(manualDecision.shouldFetchFromFirestore, true);
  assert.equal(manualDecision.reason, 'manual_refresh');
});

test('InstantStudentPortalSnapshot persists and restores sync signal timestamps cleanly across reloads', () => {
  const storage = createMemoryStorage();
  clearAllInstantHydrationCaches(storage);
  const uid = 'stu_sync_ver_1';

  saveInstantStudentPortalSnapshot(
    {
      uid,
      student: {
        id: 'AWKUM-S1',
        name: 'Student One',
        email: 's1@awkum.edu.pk',
        department: 'SE',
        program: 'BSSE',
        university: 'AWKUM',
        session: '2026-2030',
        semester: 'Fall 2026',
        section: '1A',
        cgpa: 3.6,
        phone: '',
        emergencyContact: '',
        address: '',
        avatarUrl: '',
      },
      activeEnrollment: null,
      curriculumSubjects: [],
      publishedSchedule: null,
      publishedScheduleItems: [],
      scheduleOverrides: [],
      assignments: [],
      documents: [],
      attendanceRecords: [],
      subjectAttendanceSummary: null,
      studentSubmissions: [],
      assignmentsRefreshedAt: 1765900000000,
      documentsRefreshedAt: 1765900050000,
      assignmentsSyncVersionMs: 1765900111000,
      documentsSyncVersionMs: 1765900222000,
    },
    storage
  );

  const restored = readInstantStudentPortalSnapshot(uid, storage);
  assert.ok(restored);
  assert.equal(restored.assignmentsSyncVersionMs, 1765900111000);
  assert.equal(restored.documentsSyncVersionMs, 1765900222000);
});

test('Static schema, security rules, indexes, and coursework mutation triggers stay aligned', () => {
  const rulesSrc = readSrc('firestore.rules');
  const blueprintSrc = readSrc('firebase-blueprint.json');
  const indexesSrc = readSrc('firestore.indexes.json');
  const attendanceSrc = readSrc('src/lib/attendanceService.ts');
  const refreshSrc = readSrc('src/lib/studentContentRefreshService.ts');
  const teacherSrc = readSrc('src/lib/teacherService.ts');

  assert.ok(rulesSrc.includes('match /sectionContentSync/{syncId}'));
  assert.ok(!rulesSrc.includes('allow read, write: if true'));
  assert.ok(blueprintSrc.includes('"SectionContentSync"'));
  assert.ok(blueprintSrc.includes('"/sectionContentSync/{sectionId}"'));

  // Composite indexes for rolling 14-day attendance window & archive queries
  const indexesParsed = JSON.parse(indexesSrc);
  const attIndexes = (indexesParsed.indexes || []).filter((i: any) => i.collectionGroup === 'attendanceSessions');
  assert.ok(
    attIndexes.some(
      (i: any) =>
        i.fields?.[0]?.fieldPath === 'classId' &&
        i.fields?.[1]?.fieldPath === 'date' &&
        i.fields?.[1]?.order === 'DESCENDING'
    ),
    'attendanceSessions must have (classId ASC, date DESC) composite index'
  );

  assert.ok(attendanceSrc.includes("where('date', '>=', cutoffDate)"));
  assert.ok(attendanceSrc.includes("where('date', '<', cutoffDate)"));
  assert.ok(attendanceSrc.includes("channels: ['attendanceHistory']"));

  assert.ok(refreshSrc.includes("params.mode === 'manual'"));
  assert.ok(refreshSrc.includes('await getDocsFromServer(q)'));
  assert.ok(refreshSrc.includes(': await getDocs(q)'));

  assert.ok(teacherSrc.includes("channels: ['assignments']"));
  assert.ok(teacherSrc.includes("channels: ['documents']"));
});
