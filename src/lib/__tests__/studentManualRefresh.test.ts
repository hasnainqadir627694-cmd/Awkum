import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearAllInstantHydrationCaches,
  readInstantStudentPortalSnapshot,
  saveInstantStudentPortalSnapshot,
} from '../instantHydrationCache';
import {
  STUDENT_ASSIGNMENTS_PAGE_LIMIT,
  STUDENT_DOCUMENTS_PAGE_LIMIT,
  fetchStudentAssignmentsOnce,
  fetchStudentDocumentsOnce,
  getActiveInFlightStudentContentCount,
  invalidateStudentContentSessionScope,
} from '../studentContentRefreshService';
import {
  clearInFlightScheduleFetches,
  evaluatePublishedScheduleUpdate,
  fetchPublishedScheduleOnce,
  getActiveInFlightScheduleFetchCount,
  validateAndNormalizePublishedSchedule,
} from '../scheduleService';
import {
  getClientFirestoreMetricsSnapshot,
  resetClientFirestoreMetrics,
  setClientMetricsRole,
} from '../clientFirestoreMetrics';
import type { RecurringSchedule } from '../scheduleEngine';

const ROOT = process.cwd();

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function installMockLocalStorage() {
  const mem = createMemoryStorage();
  const prev = (globalThis as any).localStorage;
  (globalThis as any).localStorage = mem;
  return () => {
    if (prev === undefined) {
      delete (globalThis as any).localStorage;
    } else {
      (globalThis as any).localStorage = prev;
    }
  };
}

function makePublishedSchedule(overrides: Partial<RecurringSchedule> = {}): RecurringSchedule {
  return {
    id: 'schedule_bsse_1a',
    classId: 'BSSE 1A',
    semester: 'Fall 2026',
    startDate: '2026-09-01',
    endDate: '2027-01-31',
    status: 'published',
    publishedVersion: 1,
    publishedAt: '2026-10-01T08:00:00.000Z',
    updatedAt: '2026-10-01T08:00:00.000Z',
    createdAt: '2026-10-01T08:00:00.000Z',
    activeDays: ['Mon'],
    notes: '',
    items: [
      {
        id: 'slot-1',
        subjectId: 'subj-pf',
        subjectCode: 'SE-101',
        subjectName: 'Programming Fundamentals',
        teacherName: 'Dr. Khan',
        day: 'Mon',
        startTime: '09:00',
        endTime: '10:30',
        room: 'Lab 2',
      },
    ],
    ...overrides,
  };
}

// 1. Cached assignments display immediately before manual refresh
test('Case 1: cached assignments hydrate immediately on frame 0 before any manual refresh', () => {
  const mem = createMemoryStorage();
  clearAllInstantHydrationCaches(mem);
  const uid = 'uid-student-cache-1';
  saveInstantStudentPortalSnapshot(
    {
      uid,
      student: {
        id: 'AWKUM-1',
        name: 'Test Student',
        email: 'stu1@awkum.edu.pk',
        department: 'Software Engineering',
        program: 'BSSE',
        university: 'AWKUM',
        session: '2026-2030',
        semester: 'Fall 2026',
        section: '1A',
        cgpa: 3.5,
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
      assignments: [
        {
          id: 'asg-cached-1',
          subjectId: 'subj-pf',
          subjectName: 'Programming Fundamentals',
          title: 'Lab 01 Pointers',
          dueDate: '2026-12-10',
          dueTime: '11:59 PM',
          status: 'todo',
          teacher: 'Dr. Khan',
          description: 'Cached task',
          questionPreview: 'Cached task',
          fullInstructions: 'Complete pointer exercises',
          totalMarks: 10,
        },
      ],
      documents: [],
      attendanceRecords: [],
      subjectAttendanceSummary: null,
      studentSubmissions: [],
      assignmentsRefreshedAt: 1733100000000,
    },
    mem
  );

  const snap = readInstantStudentPortalSnapshot(uid, mem);
  assert.ok(snap);
  assert.equal(snap.assignments.length, 1);
  assert.equal(snap.assignments[0].id, 'asg-cached-1');
  assert.equal(snap.assignmentsRefreshedAt, 1733100000000);

  const appSrc = readSrc('src/App.tsx');
  assert.ok(appSrc.includes('INITIAL_STUDENT_SNAPSHOT?.assignments'));
});

// 2. Initial assignments load executes once per page visit (never on every rerender)
test('Case 2: initial assignments load executes once per visited scope without rerender loops', async () => {
  resetClientFirestoreMetrics();
  invalidateStudentContentSessionScope();
  setClientMetricsRole('student');

  let queriesExecuted = 0;
  const result = await fetchStudentAssignmentsOnce({
    uid: 'uid-stu-2',
    sectionId: 'sec_bsse_1a',
    mode: 'initial',
    executeQuery: async ({ kind, pageLimit }) => {
      queriesExecuted += 1;
      assert.equal(kind, 'assignments');
      assert.equal(pageLimit, STUDENT_ASSIGNMENTS_PAGE_LIMIT);
      return {
        size: 1,
        fromCache: false,
        docs: [
          {
            id: 'asg-1',
            data: () => ({ title: 'HW 1', dueDate: '2026-12-15', subjectId: 's1' }),
          },
        ],
      };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(queriesExecuted, 1);

  const appSrc = readSrc('src/App.tsx');
  assert.ok(appSrc.includes('initialAssignmentsFetchedKeyRef.current !== contentScopeKey'));
  assert.ok(appSrc.includes('!hasCachedPortalSnapshot'));
});

// 3. No onSnapshot listener is opened for Student Portal assignments
test('Case 3: Student Portal opens zero onSnapshot listeners for assignments and Refresh Assignments UI is present', () => {
  const appSrc = readSrc('src/App.tsx');
  const refreshServiceSrc = readSrc('src/lib/studentContentRefreshService.ts');
  const assignmentsScreenSrc = readSrc('src/components/screens/AssignmentsScreen.tsx');
  const subjectDetailSrc = readSrc('src/components/screens/SubjectDetailView.tsx');

  const effect6aMatch = appSrc.match(/\/\/ 6A\.[\s\S]*?\/\/ 6B\./);
  assert.ok(effect6aMatch);
  assert.equal(/\bonSnapshot\s*\(/.test(effect6aMatch[0]), false);
  assert.equal(/\bonSnapshot\s*\(/.test(refreshServiceSrc), false);
  assert.ok(assignmentsScreenSrc.includes('Refresh Assignments'));
  assert.ok(subjectDetailSrc.includes('Refresh Assignments'));
});

// 4. Clicking Refresh Assignments fetches latest assignments from server
test('Case 4: manual Refresh Assignments fetches latest assignments from server with mode="manual"', async () => {
  resetClientFirestoreMetrics();
  invalidateStudentContentSessionScope();
  setClientMetricsRole('student');

  const existing = [{ id: 'asg-1', data: { title: 'Task 1', updatedAt: '2026-12-01T10:00:00Z' } }];
  let observedMode = '';

  const res = await fetchStudentAssignmentsOnce({
    uid: 'uid-stu-4',
    sectionId: 'sec_bsse_1a',
    mode: 'manual',
    existingRawDocs: existing,
    executeQuery: async ({ mode }) => {
      observedMode = mode;
      return {
        size: 2,
        fromCache: false,
        docs: [
          { id: 'asg-1', data: () => ({ title: 'Task 1', updatedAt: '2026-12-01T10:00:00Z' }) },
          { id: 'asg-2', data: () => ({ title: 'Task 2 (New)', updatedAt: '2026-12-02T09:00:00Z' }) },
        ],
      };
    },
  });

  assert.equal(observedMode, 'manual');
  assert.equal(res.ok, true);
  assert.equal(res.outcome, 'updated');
  assert.equal(res.changed, true);
  assert.equal(res.rawDocs?.length, 2);
  assert.equal(res.message, 'Assignments updated');

  const snap = getClientFirestoreMetricsSnapshot();
  assert.equal(snap.manualRefreshCount, 1);
  assert.equal(snap.serverFetchCount, 1);
  assert.equal(snap.activeListenerCount, 0);
});

// 5. Assignments Refresh shows "Already up to date" when nothing changed
test('Case 5: Refresh Assignments returns "Already up to date" when server matches current state', async () => {
  invalidateStudentContentSessionScope();
  const existing = [
    { id: 'asg-1', data: { title: 'Task 1', status: 'todo', updatedAt: '2026-12-01T10:00:00Z' } },
  ];

  const res = await fetchStudentAssignmentsOnce({
    uid: 'uid-stu-5',
    sectionId: 'sec_bsse_1a',
    mode: 'manual',
    existingRawDocs: existing,
    executeQuery: async () => ({
      size: 1,
      fromCache: false,
      docs: [
        {
          id: 'asg-1',
          data: () => ({ title: 'Task 1', status: 'todo', updatedAt: '2026-12-01T10:00:00Z' }),
        },
      ],
    }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.outcome, 'up_to_date');
  assert.equal(res.changed, false);
  assert.equal(res.message, 'Already up to date');
});

// 6. Failed Assignments Refresh preserves previously displayed cached assignments
test('Case 6: failed Refresh Assignments preserves existing cached assignments and returns honest error', async () => {
  invalidateStudentContentSessionScope();
  const res = await fetchStudentAssignmentsOnce({
    uid: 'uid-stu-6',
    sectionId: 'sec_bsse_1a',
    mode: 'manual',
    existingRawDocs: [{ id: 'asg-cached', data: { title: 'Cached Homework' } }],
    executeQuery: async () => {
      throw new Error('FirebaseError: unavailable');
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.outcome, 'error');
  assert.equal(res.rawDocs, null);
  assert.equal(res.preservedExisting, true);
  assert.ok(res.message.includes('offline') || res.message.includes('previous') || res.message.includes('Unable to reach server'));
});

// 7. Cached documents/study material display immediately before manual refresh
test('Case 7: cached study material documents hydrate immediately before manual refresh', () => {
  const mem = createMemoryStorage();
  clearAllInstantHydrationCaches(mem);
  const uid = 'uid-stu-7';
  saveInstantStudentPortalSnapshot(
    {
      uid,
      student: {
        id: 'AWKUM-7',
        name: 'Test Student 7',
        email: 'stu7@awkum.edu.pk',
        department: 'Software Engineering',
        program: 'BSSE',
        university: 'AWKUM',
        session: '2026-2030',
        semester: 'Fall 2026',
        section: '1A',
        cgpa: 3.5,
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
      documents: [
        {
          id: 'doc-cached-1',
          subjectId: 'subj-pf',
          subjectName: 'Programming Fundamentals',
          title: 'Week 1 Lecture Slides.pdf',
          category: 'Lecture Notes',
          fileType: 'pdf',
          fileSize: '1.2 MB',
          uploadDate: '2026-10-02',
          uploader: 'Dr. Khan',
          description: 'Cached lecture slides',
          previewSnippet: ['Week 1 introduction'],
        },
      ],
      attendanceRecords: [],
      subjectAttendanceSummary: null,
      studentSubmissions: [],
      documentsRefreshedAt: 1733100123000,
    },
    mem
  );

  const snap = readInstantStudentPortalSnapshot(uid, mem);
  assert.ok(snap);
  assert.equal(snap.documents.length, 1);
  assert.equal(snap.documents[0].title, 'Week 1 Lecture Slides.pdf');
  assert.equal(snap.documentsRefreshedAt, 1733100123000);
});

// 8. Documents initial fetch executes once per visit without real-time listener
test('Case 8: documents initial fetch executes once per visit with bounded page limit and zero listeners', async () => {
  invalidateStudentContentSessionScope();
  let calls = 0;

  const res = await fetchStudentDocumentsOnce({
    uid: 'uid-stu-8',
    sectionId: 'sec_bsse_1a',
    mode: 'initial',
    executeQuery: async ({ kind, pageLimit }) => {
      calls += 1;
      assert.equal(kind, 'documents');
      assert.equal(pageLimit, STUDENT_DOCUMENTS_PAGE_LIMIT);
      return {
        size: 1,
        fromCache: false,
        docs: [{ id: 'doc-1', data: () => ({ title: 'Syllabus.pdf', fileType: 'pdf' }) }],
      };
    },
  });

  assert.equal(calls, 1);
  assert.equal(res.ok, true);
  assert.equal(res.rawDocs?.length, 1);

  const appSrc = readSrc('src/App.tsx');
  assert.ok(appSrc.includes('initialDocumentsFetchedKeyRef.current !== contentScopeKey'));
  assert.ok(appSrc.includes('!hasCachedPortalSnapshot'));
});

// 9. Clicking Refresh Documents loads newly uploaded teacher documents
test('Case 9: clicking Refresh Documents fetches newly uploaded teacher documents from server', async () => {
  invalidateStudentContentSessionScope();
  const classesSrc = readSrc('src/components/screens/ClassesScreen.tsx');
  const subjectDetailSrc = readSrc('src/components/screens/SubjectDetailView.tsx');
  assert.ok(classesSrc.includes('Refresh Documents'));
  assert.ok(subjectDetailSrc.includes('Refresh Documents'));

  const res = await fetchStudentDocumentsOnce({
    uid: 'uid-stu-9',
    sectionId: 'sec_bsse_1a',
    mode: 'manual',
    existingRawDocs: [{ id: 'doc-1', data: { title: 'Week 1 Slides' } }],
    executeQuery: async () => ({
      size: 2,
      fromCache: false,
      docs: [
        { id: 'doc-1', data: () => ({ title: 'Week 1 Slides' }) },
        { id: 'doc-2', data: () => ({ title: 'Week 2 Lab Manual' }) },
      ],
    }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.outcome, 'updated');
  assert.equal(res.changed, true);
  assert.equal(res.rawDocs?.length, 2);
  assert.equal(res.message, 'Documents updated');
});

// 10. Cached/last-known-good schedule displays immediately on Schedule open without real-time listener
test('Case 10: cached published schedule hydrates immediately without opening subscribeToPublishedSchedule listener', () => {
  const mem = createMemoryStorage();
  clearAllInstantHydrationCaches(mem);
  const uid = 'uid-stu-10';
  const cachedSched = makePublishedSchedule({ publishedVersion: 3 });
  saveInstantStudentPortalSnapshot(
    {
      uid,
      student: {
        id: 'AWKUM-10',
        name: 'Test Student 10',
        email: 'stu10@awkum.edu.pk',
        department: 'Software Engineering',
        program: 'BSSE',
        university: 'AWKUM',
        session: '2026-2030',
        semester: 'Fall 2026',
        section: '1A',
        cgpa: 3.5,
        phone: '',
        emergencyContact: '',
        address: '',
        avatarUrl: '',
      },
      activeEnrollment: null,
      curriculumSubjects: [],
      publishedSchedule: cachedSched,
      publishedScheduleItems: [],
      scheduleOverrides: [],
      assignments: [],
      documents: [],
      attendanceRecords: [],
      subjectAttendanceSummary: null,
      studentSubmissions: [],
      scheduleRefreshedAt: 1733100500000,
    },
    mem
  );

  const snap = readInstantStudentPortalSnapshot(uid, mem);
  assert.ok(snap?.publishedSchedule);
  assert.equal(snap.publishedSchedule.publishedVersion, 3);
  assert.equal(snap.scheduleRefreshedAt, 1733100500000);
});

// 11. subscribeToPublishedSchedule is NOT called in Student Portal (App.tsx), while preserved in CR Portal
test('Case 11: Student Portal App.tsx removes subscribeToPublishedSchedule while CRSchedulePlannerView preserves it', () => {
  const appSrc = readSrc('src/App.tsx');
  const crPlannerSrc = readSrc('src/components/cr/CRSchedulePlannerView.tsx');
  const scheduleScreenSrc = readSrc('src/components/screens/ScheduleScreen.tsx');

  assert.equal(appSrc.includes('subscribeToPublishedSchedule'), false);
  assert.ok(appSrc.includes('fetchPublishedScheduleOnce'));
  assert.ok(crPlannerSrc.includes('subscribeToPublishedSchedule'));
  assert.ok(scheduleScreenSrc.includes('Check Latest Schedule'));
});

// 12. Clicking Check Latest Schedule fetches published schedule from server
test('Case 12: Check Latest Schedule performs one-shot server check with mode="manual"', async () => {
  clearInFlightScheduleFetches();
  resetClientFirestoreMetrics();
  setClientMetricsRole('student');

  let calledMode = '';
  const serverSched = makePublishedSchedule({ publishedVersion: 2 });

  const res = await fetchPublishedScheduleOnce({
    uid: 'uid-stu-12',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: makePublishedSchedule({ publishedVersion: 1 }),
    includeOverridesOnManual: false,
    fetchScheduleDoc: async (_classId, mode) => {
      calledMode = mode;
      return {
        exists: true,
        id: 'schedule_bsse_1a',
        data: serverSched as any,
        fromCache: false,
      };
    },
  });

  assert.equal(calledMode, 'manual');
  assert.equal(res.ok, true);
  assert.equal(res.outcome, 'applied');
  assert.equal(res.changed, true);
  assert.equal(res.schedule?.publishedVersion, 2);

  const metrics = getClientFirestoreMetricsSnapshot();
  assert.equal(metrics.manualRefreshCount, 1);
  assert.equal(metrics.activeListenerCount, 0);
});

// 13. Schedule remains unchanged when server returns matching publishedVersion
test('Case 13: Schedule remains unchanged ("Already up to date") when publishedVersion matches', async () => {
  clearInFlightScheduleFetches();
  const current = makePublishedSchedule({ publishedVersion: 4 });

  const res = await fetchPublishedScheduleOnce({
    uid: 'uid-stu-13',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: current,
    includeOverridesOnManual: false,
    fetchScheduleDoc: async () => ({
      exists: true,
      id: 'schedule_bsse_1a',
      data: makePublishedSchedule({ publishedVersion: 4 }) as any,
      fromCache: false,
    }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.outcome, 'up_to_date');
  assert.equal(res.changed, false);
  assert.equal(res.message, 'Already up to date');
  assert.equal(res.schedule, current);
});

// 14. Schedule updates atomically when server returns newer publishedVersion
test('Case 14: Schedule updates atomically when server returns newer publishedVersion and never downgrades lower versions', () => {
  const v2 = makePublishedSchedule({ publishedVersion: 2 });
  const v3 = makePublishedSchedule({
    publishedVersion: 3,
    publishedAt: '2026-10-05T12:00:00.000Z',
    items: [
      {
        id: 'slot-new',
        subjectId: 'subj-oop',
        subjectCode: 'SE-102',
        subjectName: 'Object Oriented Programming',
        teacherName: 'Dr. Ali',
        day: 'Tue',
        startTime: '11:00',
        endTime: '12:30',
        room: 'Room 104',
      },
    ],
  });

  const upgrade = evaluatePublishedScheduleUpdate(
    v2,
    validateAndNormalizePublishedSchedule({ exists: true, id: 'schedule_bsse_1a', data: v3 }, 'BSSE 1A')
  );
  assert.equal(upgrade.status, 'applied');
  assert.equal(upgrade.changed, true);
  assert.equal(upgrade.schedule?.publishedVersion, 3);
  assert.equal(upgrade.schedule?.items[0].subjectName, 'Object Oriented Programming');

  // Never downgrade v3 -> v1
  const downgrade = evaluatePublishedScheduleUpdate(
    v3,
    validateAndNormalizePublishedSchedule(
      { exists: true, id: 'schedule_bsse_1a', data: makePublishedSchedule({ publishedVersion: 1 }) },
      'BSSE 1A'
    )
  );
  assert.equal(downgrade.status, 'up_to_date');
  assert.equal(downgrade.changed, false);
  assert.equal(downgrade.schedule?.publishedVersion, 3);
});

// 15. Draft and invalid/wrong-class schedules are ignored and existing published schedule is preserved
test('Case 15: Draft, malformed, and class-mismatched schedules are rejected without overwriting valid schedule', async () => {
  clearInFlightScheduleFetches();
  const validCurrent = makePublishedSchedule({ publishedVersion: 2 });

  const draftRes = await fetchPublishedScheduleOnce({
    uid: 'uid-stu-15',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: validCurrent,
    includeOverridesOnManual: false,
    fetchScheduleDoc: async () => ({
      exists: true,
      id: 'schedule_bsse_1a',
      data: { ...validCurrent, status: 'draft', publishedVersion: 99 },
      fromCache: false,
    }),
  });
  assert.equal(draftRes.outcome, 'ignored_draft');
  assert.equal(draftRes.changed, false);
  assert.equal(draftRes.schedule?.publishedVersion, 2);

  const wrongClassRes = await fetchPublishedScheduleOnce({
    uid: 'uid-stu-15',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: validCurrent,
    includeOverridesOnManual: false,
    fetchScheduleDoc: async () => ({
      exists: true,
      id: 'schedule_bsse_9z',
      data: { ...validCurrent, classId: 'BSCS 7B', publishedVersion: 99 },
      fromCache: false,
    }),
  });
  assert.equal(wrongClassRes.outcome, 'ignored_invalid');
  assert.equal(wrongClassRes.changed, false);
  assert.equal(wrongClassRes.schedule?.publishedVersion, 2);

  const corruptRes = validateAndNormalizePublishedSchedule(
    { exists: true, id: 'schedule_bsse_1a', data: { status: 'published', items: 'not-an-array' } },
    'BSSE 1A'
  );
  assert.equal(corruptRes.valid, false);
  assert.equal(corruptRes.reason, 'invalid');
});

// 16. Failed Schedule Check keeps existing schedule untouched and returns clear error
test('Case 16: failed Schedule Check preserves existing published schedule and surfaces clear error', async () => {
  clearInFlightScheduleFetches();
  const existing = makePublishedSchedule({ publishedVersion: 5 });

  const res = await fetchPublishedScheduleOnce({
    uid: 'uid-stu-16',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: existing,
    includeOverridesOnManual: false,
    fetchScheduleDoc: async () => {
      throw new Error('Failed to get document from server.');
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.outcome, 'error');
  assert.equal(res.changed, false);
  assert.equal(res.preservedExisting, true);
  assert.equal(res.schedule, existing);
  assert.ok(res.message.length > 0);
});

// 17. Repeated/concurrent Refresh clicks deduplicate into a single server fetch
test('Case 17: concurrent Refresh Assignments and Check Latest Schedule clicks deduplicate into single server calls', async () => {
  invalidateStudentContentSessionScope();
  clearInFlightScheduleFetches();

  let contentExecutions = 0;
  let scheduleExecutions = 0;

  const [a1, a2, a3] = await Promise.all([
    fetchStudentAssignmentsOnce({
      uid: 'uid-stu-17',
      sectionId: 'sec_bsse_1a',
      mode: 'manual',
      executeQuery: async () => {
        contentExecutions += 1;
        await new Promise((r) => setTimeout(r, 25));
        return {
          size: 1,
          fromCache: false,
          docs: [{ id: 'asg-1', data: () => ({ title: 'A1' }) }],
        };
      },
    }),
    fetchStudentAssignmentsOnce({
      uid: 'uid-stu-17',
      sectionId: 'sec_bsse_1a',
      mode: 'manual',
      executeQuery: async () => {
        contentExecutions += 1;
        return { size: 0, fromCache: false, docs: [] };
      },
    }),
    fetchStudentAssignmentsOnce({
      uid: 'uid-stu-17',
      sectionId: 'sec_bsse_1a',
      mode: 'manual',
      executeQuery: async () => {
        contentExecutions += 1;
        return { size: 0, fromCache: false, docs: [] };
      },
    }),
  ]);

  assert.equal(contentExecutions, 1);
  assert.equal(a1.deduplicated, false);
  assert.equal(a2.deduplicated, true);
  assert.equal(a3.deduplicated, true);
  assert.equal(getActiveInFlightStudentContentCount(), 0);

  const [s1, s2] = await Promise.all([
    fetchPublishedScheduleOnce({
      uid: 'uid-stu-17',
      classId: 'BSSE 1A',
      mode: 'manual',
      includeOverridesOnManual: false,
      fetchScheduleDoc: async () => {
        scheduleExecutions += 1;
        await new Promise((r) => setTimeout(r, 25));
        return {
          exists: true,
          id: 'schedule_bsse_1a',
          data: makePublishedSchedule({ publishedVersion: 2 }) as any,
          fromCache: false,
        };
      },
    }),
    fetchPublishedScheduleOnce({
      uid: 'uid-stu-17',
      classId: 'BSSE 1A',
      mode: 'manual',
      includeOverridesOnManual: false,
      fetchScheduleDoc: async () => {
        scheduleExecutions += 1;
        return { exists: false, id: 'schedule_bsse_1a', data: null, fromCache: false };
      },
    }),
  ]);

  assert.equal(scheduleExecutions, 1);
  assert.equal(s1.deduplicated, false);
  assert.equal(s2.deduplicated, true);
  assert.equal(getActiveInFlightScheduleFetchCount(), 0);
});

// 18. Request cancelled/ignored after unmount or account switch/logout
test('Case 18: in-flight requests cancelled after unmount or account switch/logout never leak stale results', async () => {
  invalidateStudentContentSessionScope();
  clearInFlightScheduleFetches();

  // A) Unmount cancellation flag
  let unmounted = false;
  const pendingContent = fetchStudentDocumentsOnce({
    uid: 'uid-stu-18a',
    sectionId: 'sec_bsse_1a',
    mode: 'manual',
    isCancelled: () => unmounted,
    executeQuery: async () => {
      await new Promise((r) => setTimeout(r, 20));
      return {
        size: 1,
        fromCache: false,
        docs: [{ id: 'doc-leaked', data: () => ({ title: 'Secret Doc' }) }],
      };
    },
  });
  unmounted = true;
  const cancelledContent = await pendingContent;
  assert.equal(cancelledContent.outcome, 'cancelled');
  assert.equal(cancelledContent.rawDocs, null);

  // B) Logout / account switch epoch invalidation during in-flight schedule check
  const existing = makePublishedSchedule({ publishedVersion: 1 });
  const pendingSchedule = fetchPublishedScheduleOnce({
    uid: 'uid-stu-18a',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: existing,
    includeOverridesOnManual: false,
    fetchScheduleDoc: async () => {
      await new Promise((r) => setTimeout(r, 25));
      return {
        exists: true,
        id: 'schedule_bsse_1a',
        data: makePublishedSchedule({ publishedVersion: 9 }) as any,
        fromCache: false,
      };
    },
  });
  clearInFlightScheduleFetches();
  const cancelledSchedule = await pendingSchedule;
  assert.equal(cancelledSchedule.outcome, 'cancelled');
  assert.equal(cancelledSchedule.changed, false);
});

// 19. Offline mode preserves cached assignments, documents, and schedule cleanly
test('Case 19: offline mode avoids network failure loops and preserves cached assignments, documents, and schedule', async () => {
  invalidateStudentContentSessionScope();
  clearInFlightScheduleFetches();

  let serverHits = 0;
  const asgOffline = await fetchStudentAssignmentsOnce({
    uid: 'uid-stu-19',
    sectionId: 'sec_bsse_1a',
    mode: 'manual',
    isOnline: () => false,
    executeQuery: async () => {
      serverHits += 1;
      return { size: 0, fromCache: false, docs: [] };
    },
  });
  const docOffline = await fetchStudentDocumentsOnce({
    uid: 'uid-stu-19',
    sectionId: 'sec_bsse_1a',
    mode: 'manual',
    isOnline: () => false,
    executeQuery: async () => {
      serverHits += 1;
      return { size: 0, fromCache: false, docs: [] };
    },
  });
  const existingSchedule = makePublishedSchedule({ publishedVersion: 2 });
  const schedOffline = await fetchPublishedScheduleOnce({
    uid: 'uid-stu-19',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: existingSchedule,
    isOnline: () => false,
    fetchScheduleDoc: async () => {
      serverHits += 1;
      return { exists: false, id: 'schedule_bsse_1a', data: null, fromCache: false };
    },
  });

  assert.equal(serverHits, 0);
  assert.equal(asgOffline.outcome, 'offline');
  assert.equal(asgOffline.preservedExisting, true);
  assert.equal(docOffline.outcome, 'offline');
  assert.equal(docOffline.preservedExisting, true);
  assert.equal(schedOffline.outcome, 'offline');
  assert.equal(schedOffline.preservedExisting, true);
  assert.equal(schedOffline.schedule, existingSchedule);
});

// 20. Unrelated real-time listeners remain intact
test('Case 20: required real-time listeners remain intact across Student, Teacher, and CR portals', () => {
  const appSrc = readSrc('src/App.tsx');
  const teacherSrc = readSrc('src/components/teacher/TeacherLayout.tsx');
  const crPlannerSrc = readSrc('src/components/cr/CRSchedulePlannerView.tsx');

  const preservedAppListeners = [
    'subscribeToUserAccount',
    'subscribeToStudentActiveEnrollment',
    'subscribeToStudentActiveAttendanceTasks',
    'subscribeToScheduleOverrides',
    'subscribeToStudentPersonalAttendance',
    'subscribeToStudentSubjectWiseAttendance',
    'subscribeToCurriculumSubjects',
    'subscribeToStudentSubmissions',
  ];

  for (const fnName of preservedAppListeners) {
    assert.ok(appSrc.includes(fnName), `App.tsx must preserve ${fnName}`);
  }
  assert.equal(
    appSrc.includes('subscribeToStudentActiveQuizTasks') || appSrc.includes('StudentQuizTaskScreen'),
    false,
    'App.tsx must not open quiz task listeners or import StudentQuizTaskScreen'
  );

  assert.equal(
    appSrc.includes('subscribeToAcademicCalendarSettings') ||
      appSrc.includes('subscribeToAcademicCalendarEntries'),
    false,
    'App.tsx must not open live onSnapshot listeners for academicCalendarSettings or academicCalendar'
  );
  assert.ok(
    appSrc.includes('fetchAcademicCalendarBundle') && appSrc.includes('subscribeHeartbeatSync'),
    'App.tsx must load institutional academic calendar on boot and refresh via 6-hour heartbeat'
  );

  assert.ok(
    teacherSrc.includes('subscribeToTeacherAssignments') &&
      teacherSrc.includes('subscribeToTeacherDocuments'),
    'Teacher portal must preserve real-time teacher assignment and document listeners'
  );
  assert.ok(
    crPlannerSrc.includes('subscribeToPublishedSchedule'),
    'CR portal must preserve subscribeToPublishedSchedule listener'
  );
});

// 21. Final Schedule Preservation Regression Check (all 7 strict requirements)
test('Case 21: Final Schedule Preservation Regression Check for fetchPublishedScheduleOnce and evaluatePublishedScheduleUpdate', async () => {
  clearInFlightScheduleFetches();
  const lastKnownGood = makePublishedSchedule({ publishedVersion: 3, semester: 'Fall 2026 LastKnownGood' });

  // 1. No newer published schedule exists (same version & signature)
  const res1 = await fetchPublishedScheduleOnce({
    uid: 'uid-pres-1',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: lastKnownGood,
    fetchScheduleDoc: async () => ({
      exists: true,
      id: 'schedule_bsse_1a',
      data: lastKnownGood as any,
      fromCache: false,
    }),
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.changed, false);
  assert.equal(res1.schedule, lastKnownGood);

  // 2. Server returns no document (exists: false)
  const res2 = await fetchPublishedScheduleOnce({
    uid: 'uid-pres-2',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: lastKnownGood,
    fetchScheduleDoc: async () => ({
      exists: false,
      id: 'schedule_bsse_1a',
      data: null,
      fromCache: false,
    }),
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.changed, false);
  assert.equal(res2.schedule, lastKnownGood, 'Server returning no document must never clear existing last-known-good schedule');

  // 3. Fetched schedule is older than cached schedule (v2 < v3)
  const res3 = await fetchPublishedScheduleOnce({
    uid: 'uid-pres-3',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: lastKnownGood,
    fetchScheduleDoc: async () => ({
      exists: true,
      id: 'schedule_bsse_1a',
      data: makePublishedSchedule({ publishedVersion: 2 }) as any,
      fromCache: false,
    }),
  });
  assert.equal(res3.ok, true);
  assert.equal(res3.changed, false);
  assert.equal(res3.schedule, lastKnownGood);

  // 4. Fetched schedule is draft or unpublished (status: 'draft')
  const res4 = await fetchPublishedScheduleOnce({
    uid: 'uid-pres-4',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: lastKnownGood,
    fetchScheduleDoc: async () => ({
      exists: true,
      id: 'schedule_bsse_1a',
      data: { ...makePublishedSchedule({ publishedVersion: 5 }), status: 'draft' },
      fromCache: false,
    }),
  });
  assert.equal(res4.ok, true);
  assert.equal(res4.outcome, 'ignored_draft');
  assert.equal(res4.changed, false);
  assert.equal(res4.schedule, lastKnownGood);

  // 5. Network request fails / offline
  const res5 = await fetchPublishedScheduleOnce({
    uid: 'uid-pres-5',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: lastKnownGood,
    isOnline: () => false,
    fetchScheduleDoc: async () => ({ exists: true, id: 's1', data: {}, fromCache: false }),
  });
  assert.equal(res5.ok, false);
  assert.equal(res5.outcome, 'offline');
  assert.equal(res5.schedule, lastKnownGood);

  // 6. Firestore returns an error (throws exception)
  const res6 = await fetchPublishedScheduleOnce({
    uid: 'uid-pres-6',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: lastKnownGood,
    fetchScheduleDoc: async () => {
      throw new Error('Firestore read quota exceeded');
    },
  });
  assert.equal(res6.ok, false);
  assert.equal(res6.outcome, 'error');
  assert.equal(res6.schedule, lastKnownGood);

  // 7. Fetched schedule is malformed or belongs to another class (class_mismatch)
  const res7 = await fetchPublishedScheduleOnce({
    uid: 'uid-pres-7',
    classId: 'BSSE 1A',
    mode: 'manual',
    currentSchedule: lastKnownGood,
    fetchScheduleDoc: async () => ({
      exists: true,
      id: 'schedule_bsse_9z',
      data: { ...makePublishedSchedule({ publishedVersion: 10 }), classId: 'BSCS 8X' },
      fromCache: false,
    }),
  });
  assert.equal(res7.ok, true);
  assert.equal(res7.outcome, 'ignored_invalid');
  assert.equal(res7.changed, false);
  assert.equal(res7.schedule, lastKnownGood);
});
