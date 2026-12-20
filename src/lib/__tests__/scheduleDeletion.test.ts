import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveInitialWorkingSchedule,
  applyScheduleEntriesDeletion,
  buildScheduleEntriesDeletionExecutor,
  ScheduleHistoryRecord,
} from '../scheduleService';
import { RecurringSchedule, RecurringScheduleEntry, ScheduleOverrideItem } from '../scheduleEngine';

const CR_USER = {
  uid: 'uid_cr_01',
  email: 'cr.bsse1a@awkum.edu.pk',
  name: 'Bilal Khan',
};

function makeEntry(overrides: Partial<RecurringScheduleEntry> = {}): RecurringScheduleEntry {
  return {
    id: overrides.id || 'entry_mon_1',
    day: overrides.day || 'mon',
    startTime: overrides.startTime || '09:00 AM',
    endTime: overrides.endTime || '10:25 AM',
    subjectId: overrides.subjectId || 'sub_cs101',
    subjectCode: overrides.subjectCode || 'CS-101',
    subjectName: overrides.subjectName || 'Programming Fundamentals',
    room: overrides.room || 'Room 204',
    teacherName: overrides.teacherName || 'Dr. Ayesha',
  };
}

function makeSchedule(overrides: Partial<RecurringSchedule> = {}): RecurringSchedule {
  return {
    id: overrides.id || 'schedule_bsse_1a',
    classId: overrides.classId || 'BSSE 1A',
    semester: overrides.semester || 'Fall 2026',
    startDate: overrides.startDate || '2026-09-01',
    endDate: overrides.endDate || '2027-01-31',
    status: overrides.status || 'published',
    publishedVersion: overrides.publishedVersion ?? 2,
    items: overrides.items ?? [],
    activeDays: overrides.activeDays ?? [],
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
  };
}

test('resolveInitialWorkingSchedule never reactivates deleted classes from published when draft is intentionally empty', () => {
  const emptyDraft = makeSchedule({
    id: 'draft_bsse_1a',
    status: 'draft',
    items: [],
    activeDays: [],
  });
  const stalePublished = makeSchedule({
    id: 'schedule_bsse_1a',
    status: 'published',
    items: [makeEntry({ id: 'entry_mon_1', day: 'Mon' })],
    activeDays: ['mon'],
  });

  const resolved = resolveInitialWorkingSchedule(emptyDraft, stalePublished);
  assert.ok(resolved);
  assert.equal(resolved.items.length, 0);
  assert.deepEqual(resolved.activeDays, []);
});

test('resolveInitialWorkingSchedule inherits published schedule only when no draft document exists and normalizes weekdays', () => {
  const published = makeSchedule({
    id: 'schedule_bsse_1a',
    status: 'published',
    items: [
      makeEntry({ id: 'entry_mon_1', day: 'Mon' }),
      makeEntry({ id: 'entry_tue_1', day: 'Tue', subjectCode: 'SE-102' }),
    ],
  });

  const resolved = resolveInitialWorkingSchedule(null, published);
  assert.ok(resolved);
  assert.equal(resolved.status, 'draft');
  assert.equal(resolved.items.length, 2);
  assert.equal(resolved.items[0].day, 'mon');
  assert.equal(resolved.items[1].day, 'tue');
  assert.deepEqual(resolved.activeDays, ['mon', 'tue']);
});

test('applyScheduleEntriesDeletion selectively prunes deleted ID from live published schedule without leaking unpublished draft entries', () => {
  const entryA = makeEntry({ id: 'entry_a', day: 'mon', subjectCode: 'CS-101' });
  const entryB = makeEntry({ id: 'entry_b', day: 'mon', subjectCode: 'CS-102', startTime: '11:00 AM', endTime: '12:25 PM' });
  const unpublishedDraftEntryC = makeEntry({ id: 'entry_c_draft', day: 'tue', subjectCode: 'MATH-101' });

  const published = makeSchedule({
    id: 'schedule_bsse_1a',
    status: 'published',
    publishedVersion: 3,
    items: [entryA, entryB],
    activeDays: ['mon'],
  });
  const draft = makeSchedule({
    id: 'draft_bsse_1a',
    status: 'draft',
    publishedVersion: 3,
    items: [entryA, entryB, unpublishedDraftEntryC],
    activeDays: ['mon', 'tue'],
  });

  const result = applyScheduleEntriesDeletion({
    draft,
    published,
    entryIdsToDelete: ['entry_b'],
    nowIso: '2026-11-21T12:00:00.000Z',
  });

  assert.equal(result.removedFromDraftCount, 1);
  assert.equal(result.removedFromPublishedCount, 1);
  assert.equal(result.publishedChanged, true);
  assert.deepEqual(
    result.nextDraft.items.map((i) => i.id),
    ['entry_a', 'entry_c_draft']
  );
  // Live published schedule must drop entry_b AND must NOT leak entry_c_draft
  assert.ok(result.nextPublished);
  assert.deepEqual(
    result.nextPublished.items.map((i) => i.id),
    ['entry_a']
  );
  assert.equal(result.nextPublished.publishedVersion, 4);
});

test('deleteScheduleEntries executor permanently removes single & last class, updates live student schedule, archives history, and deletes linked overrides', async () => {
  const entry1 = makeEntry({ id: 'entry_mon_1', day: 'Mon', subjectCode: 'CS-101' });
  const entry2 = makeEntry({ id: 'entry_tue_1', day: 'Tue', subjectCode: 'SE-201' });

  let storedDraft: RecurringSchedule | null = makeSchedule({
    id: 'draft_bsse_1a',
    status: 'draft',
    publishedVersion: 1,
    items: [entry1, entry2],
    activeDays: ['mon', 'tue'],
  });
  let storedPublished: RecurringSchedule | null = makeSchedule({
    id: 'schedule_bsse_1a',
    status: 'published',
    publishedVersion: 1,
    items: [entry1, entry2],
    activeDays: ['mon', 'tue'],
  });
  const storedHistory: Record<string, ScheduleHistoryRecord> = {};
  let storedOverrides: ScheduleOverrideItem[] = [
    {
      id: 'ov_mon_1',
      classId: 'BSSE 1A',
      date: '2026-11-23',
      entryId: 'entry_mon_1',
      type: 'cancelled',
      reason: 'Holiday',
    },
    {
      id: 'ov_tue_1',
      classId: 'BSSE 1A',
      date: '2026-11-24',
      entryId: 'entry_tue_1',
      type: 'rescheduled',
      reason: 'Room change',
    },
  ];
  const audits: Array<{ action: string; details: string }> = [];

  const executeDelete = buildScheduleEntriesDeletionExecutor({
    getPublishedSchedule: async () => storedPublished,
    saveDraftDocument: async (_docId, draft) => {
      storedDraft = draft;
    },
    savePublishedDocument: async (_docId, pub) => {
      storedPublished = pub;
    },
    saveHistoryDocument: async (docId, hist) => {
      storedHistory[docId] = hist;
    },
    listClassOverrides: async () => storedOverrides,
    deleteOverrideDocument: async (overrideId) => {
      storedOverrides = storedOverrides.filter((o) => o.id !== overrideId);
    },
    recordAudit: async (entry) => {
      audits.push({ action: entry.action, details: entry.details });
    },
    now: () => '2026-11-21T15:00:00.000Z',
  });

  // 1. Delete entry_mon_1 (single class)
  const firstRes = await executeDelete({
    workingDraft: storedDraft,
    entryIdsToDelete: ['entry_mon_1'],
    crUser: CR_USER,
    reasonLabel: 'CS-101 on Monday',
  });

  assert.equal(firstRes.success, true);
  assert.equal(firstRes.publishedSynced, true);
  assert.equal(firstRes.newVersion, 2);
  assert.equal(firstRes.removedOverridesCount, 1);
  assert.deepEqual(
    storedDraft?.items.map((i) => i.id),
    ['entry_tue_1']
  );
  assert.deepEqual(
    storedPublished?.items.map((i) => i.id),
    ['entry_tue_1']
  );
  assert.deepEqual(
    storedOverrides.map((o) => o.id),
    ['ov_tue_1']
  );
  assert.ok(storedHistory['bsse_1a_v2']);
  assert.equal(audits.length, 1);

  // 2. Delete the LAST remaining class (entry_tue_1) — must leave both draft & published empty
  const secondRes = await executeDelete({
    workingDraft: storedDraft!,
    entryIdsToDelete: ['entry_tue_1'],
    crUser: CR_USER,
    reasonLabel: 'SE-201 on Tuesday',
  });

  assert.equal(secondRes.success, true);
  assert.equal(secondRes.publishedSynced, true);
  assert.equal(secondRes.newVersion, 3);
  assert.equal(secondRes.removedOverridesCount, 1);
  assert.equal(storedDraft?.items.length, 0);
  assert.equal(storedPublished?.items.length, 0);
  assert.equal(storedOverrides.length, 0);

  // 3. Simulate page reload / revisiting CR planner — deleted classes MUST NOT reactivate!
  const reloadedWorking = resolveInitialWorkingSchedule(storedDraft, storedPublished);
  assert.ok(reloadedWorking);
  assert.equal(reloadedWorking.items.length, 0);
});

test('deleteScheduleEntries executor handles Clear Day and aborts cleanly on Firestore permission failure without mutating draft', async () => {
  const mon1 = makeEntry({ id: 'entry_mon_1', day: 'mon' });
  const mon2 = makeEntry({ id: 'entry_mon_2', day: 'mon', startTime: '11:00 AM', endTime: '12:25 PM' });
  const wed1 = makeEntry({ id: 'entry_wed_1', day: 'wed' });

  let draftWrites = 0;
  const published = makeSchedule({
    items: [mon1, mon2, wed1],
    activeDays: ['mon', 'wed'],
  });
  const draft = makeSchedule({
    id: 'draft_bsse_1a',
    status: 'draft',
    items: [mon1, mon2, wed1],
    activeDays: ['mon', 'wed'],
  });

  // Case A: Firestore rejects live published write (e.g., revoked CR permissions)
  const failingDelete = buildScheduleEntriesDeletionExecutor({
    getPublishedSchedule: async () => published,
    savePublishedDocument: async () => {
      throw new Error('Missing or insufficient permissions.');
    },
    saveHistoryDocument: async () => {},
    saveDraftDocument: async () => {
      draftWrites += 1;
    },
    listClassOverrides: async () => [],
    deleteOverrideDocument: async () => {},
    recordAudit: async () => {},
  });

  const failRes = await failingDelete({
    workingDraft: draft,
    entryIdsToDelete: ['entry_mon_1', 'entry_mon_2'],
    crUser: CR_USER,
  });

  assert.equal(failRes.success, false);
  assert.match(failRes.error || '', /permissions/i);
  assert.equal(draftWrites, 0, 'Draft must not be mutated if live published schedule write fails');
});

test('static regression checks on CRSchedulePlannerView, ScheduleScreen, and App', () => {
  const plannerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/cr/CRSchedulePlannerView.tsx'),
    'utf8'
  );
  const studentScheduleSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/screens/ScheduleScreen.tsx'),
    'utf8'
  );
  const appSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/App.tsx'),
    'utf8'
  );

  assert.ok(plannerSrc.includes('deleteScheduleEntries'), 'CRSchedulePlannerView must call authoritative deleteScheduleEntries');
  assert.ok(plannerSrc.includes('resolveInitialWorkingSchedule'), 'CRSchedulePlannerView must resolve initial draft without reactivating empty drafts');
  assert.ok(plannerSrc.includes('handleConfirmClearDay'), 'CRSchedulePlannerView must support confirmation-gated Clear Day');
  assert.ok(plannerSrc.includes('Confirm Delete'), 'CRSchedulePlannerView must require explicit delete confirmation');
  assert.ok(!plannerSrc.includes("useState<WeekdayCode>('Mon')"), 'CRSchedulePlannerView must initialize selectedDay with canonical lowercase weekday');
  assert.ok(!plannerSrc.includes('window.confirm('), 'CRSchedulePlannerView should use in-app confirmation modals rather than window.confirm');

  assert.ok(studentScheduleSrc.includes('normalizeWeekday'), 'ScheduleScreen must normalize weekday codes');
  assert.ok(!studentScheduleSrc.includes('if (publishedSchedule && publishedSchedule.items.length > 0)'), 'ScheduleScreen must not fall back to stale scheduleItems when publishedSchedule is empty');

  assert.ok(!appSrc.includes('setPublishedScheduleItems([]);') || appSrc.includes('res.outcome === \'no_published_schedule\''), 'App must preserve existing published schedule when no published schedule is found during a refresh');
});
